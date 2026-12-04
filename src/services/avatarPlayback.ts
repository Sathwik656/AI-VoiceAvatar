import type { AvatarAudio } from '../utils/audioProcessor'
import { AvatarAudioError, type AvatarAudioChannelStatus, type AvatarSpeechEvent } from './liveAvatarService'
import type { SegmentCompletion } from '../types/speech'

/**
 * Plays ONE segment through the live avatar and says when it is over.
 *
 * What the SDK can and cannot tell us (LiveAvatar SDK 0.0.20):
 *  - `repeatAudio()` returns as soon as the audio was handed to the WebSocket. That
 *    is "submitted", not "played".
 *  - `avatar.speak_started` / `avatar.speak_ended` carry no ID that can be matched
 *    to a segment, and there is no `speak_ended` for speech that was interrupted.
 *
 * So a segment is sent only after the previous one has finished (one in flight at a
 * time), events are accepted only while a segment is awaited, and the end is never
 * taken from `speak_ended` alone: a timer based on the audio's own duration also
 * ends the segment. How sure we are is reported as the completion level:
 *   confirmed   - started and ended were both reported;
 *   estimated   - only started was reported, the timer ended it;
 *   unconfirmed - nothing was reported, the timer ended it.
 */

export interface AvatarAudioPort {
  getAudioChannelStatus(): AvatarAudioChannelStatus
  speakAudio(base64Pcm: string, signal?: AbortSignal): Promise<void>
  interrupt(): void
  subscribeSpeech(listener: (event: AvatarSpeechEvent) => void): () => void
}

/** The abort reason used when the avatar session ended while a segment was playing. */
export class AvatarPlaybackLostError extends Error {
  constructor() {
    super('The avatar disconnected while speaking.')
    this.name = 'AvatarPlaybackLostError'
  }
}

export interface AvatarPlaybackOptions {
  /** Extra time after the audio's duration before an unreported segment is considered over. */
  fallbackGraceMs: number
  /** Time after `avatar.speak_started` before ARIA stops waiting for `avatar.speak_ended`. */
  endGraceMs: number
  /** How long to wait for `avatar.speak_started` before logging that it never came. */
  startWarningMs: number
}

export const DEFAULT_AVATAR_PLAYBACK_OPTIONS: AvatarPlaybackOptions = {
  fallbackGraceMs: 3_000,
  endGraceMs: 1_500,
  startWarningMs: 8_000,
}

const abortError = () => new DOMException('Playback was cancelled.', 'AbortError')

interface Waiting {
  startedSeen: boolean
  onStarted: () => void
  finish: (completion: SegmentCompletion) => void
}

export class AvatarPlayback {
  private readonly port: AvatarAudioPort
  private readonly options: AvatarPlaybackOptions
  private waiting: Waiting | null = null

  constructor(port: AvatarAudioPort, options: Partial<AvatarPlaybackOptions> = {}) {
    this.port = port
    this.options = { ...DEFAULT_AVATAR_PLAYBACK_OPTIONS, ...options }
  }

  /** Listens to the avatar's speech events. Returns the cleanup (Strict-Mode safe). */
  attach(): () => void {
    return this.port.subscribeSpeech((event) => this.handleEvent(event))
  }

  /** Whether the avatar can take audio right now (never sends anything, never throws). */
  channelStatus(): AvatarAudioChannelStatus {
    return this.port.getAudioChannelStatus()
  }

  /**
   * Sends `audio` to the avatar and resolves when the segment is over. `onSent` fires once
   * the audio was submitted to the WebSocket; `onStarted` fires only once the avatar
   * actually reports `avatar.speak_started`. Rejects with AvatarAudioError (not sent),
   * AvatarPlaybackLostError (the avatar went away; `signal.reason`) or AbortError (cancelled).
   * When the audio was already sent, cancelling also asks the avatar to stop, so it does not keep talking.
   */
  async play(
    audio: AvatarAudio,
    signal: AbortSignal,
    onSent: () => void,
    onStarted?: () => void
  ): Promise<SegmentCompletion> {
    const reject = (): never => {
      throw signal.reason instanceof AvatarPlaybackLostError ? signal.reason : abortError()
    }
    if (signal.aborted) return reject()

    try {
      await this.port.speakAudio(audio.base64, signal)
    } catch (failure) {
      if (signal.aborted) return reject()
      throw failure
    }
    if (signal.aborted) {
      // Cancelled while the audio was being handed over: make sure it does not play.
      this.interrupt('cancelled while sending')
      return reject()
    }
    console.info(`[avatar-audio] submitted ${(audio.durationMs / 1000).toFixed(1)} s of audio (playback is confirmed only by the avatar's own events)`)
    onSent()

    return new Promise<SegmentCompletion>((resolve, rejectPromise) => {
      let endTimer: ReturnType<typeof setTimeout> | null = null
      let warnTimer: ReturnType<typeof setTimeout> | null = null
      let settled = false

      const cleanup = () => {
        if (endTimer) clearTimeout(endTimer)
        if (warnTimer) clearTimeout(warnTimer)
        signal.removeEventListener('abort', onAbort)
        if (this.waiting === waiting) this.waiting = null
      }
      const finish = (completion: SegmentCompletion) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(completion)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        this.interrupt(signal.reason instanceof AvatarPlaybackLostError ? 'the avatar was lost' : 'cancelled')
        rejectPromise(signal.reason instanceof AvatarPlaybackLostError ? signal.reason : abortError())
      }
      const waiting: Waiting = {
        startedSeen: false,
        finish,
        // Once started, the end is at most the audio's length away.
        onStarted: () => {
          onStarted?.()
          scheduleEnd(audio.durationMs + this.options.endGraceMs)
        },
      }

      const scheduleEnd = (afterMs: number) => {
        if (endTimer) clearTimeout(endTimer)
        endTimer = setTimeout(() => {
          if (!waiting.startedSeen) {
            console.warn(
              '[avatar-audio] the avatar never reported that it started speaking; the segment was ended by timer. Check the WebSocket frames in DevTools (Network > WS).'
            )
          }
          finish(waiting.startedSeen ? 'estimated' : 'unconfirmed')
        }, afterMs)
      }

      this.waiting = waiting
      signal.addEventListener('abort', onAbort, { once: true })
      // Safety net: leave the speaking state even if the avatar never reports anything.
      scheduleEnd(audio.durationMs + this.options.fallbackGraceMs)
      warnTimer = setTimeout(() => {
        if (!waiting.startedSeen) console.warn('[avatar-audio] the avatar has not reported that it started speaking yet.')
      }, this.options.startWarningMs)
    })
  }

  private handleEvent(event: AvatarSpeechEvent): void {
    const waiting = this.waiting
    // Only speech that ARIA itself sent counts. Late events from a segment that was
    // interrupted or replaced are ignored (the SDK does not say which one they are for).
    if (!waiting) return
    if (event === 'started') {
      if (waiting.startedSeen) return
      waiting.startedSeen = true
      waiting.onStarted()
    } else if (waiting.startedSeen) {
      waiting.finish('confirmed')
    }
  }

  /** Asks the avatar to stop. Never throws; returns the failure message, if any. */
  interrupt(reason: string): string | null {
    try {
      this.port.interrupt()
      console.info(`[avatar-audio] interrupted the avatar (${reason})`)
      return null
    } catch (failure) {
      const code = failure instanceof AvatarAudioError ? failure.code : 'UNEXPECTED'
      console.warn(`[avatar-audio] could not interrupt the avatar (${reason}): ${code}`)
      return failure instanceof AvatarAudioError ? failure.message : 'The avatar could not be interrupted.'
    }
  }
}
