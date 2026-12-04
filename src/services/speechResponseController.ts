import { AudioProcessingError, type AvatarAudio } from '../utils/audioProcessor'
import { DEFAULT_SEGMENT_LIMITS, segmentText, type SegmentLimits } from '../utils/textSegmenter'
import { SpeechGenerationError, isAbortError, prepareSpeechText } from './geminiTTS'
import { AvatarAudioError } from './liveAvatarService'
import {
  AvatarPlayback,
  AvatarPlaybackLostError,
  type AvatarAudioPort,
  type AvatarPlaybackOptions,
} from './avatarPlayback'
import { BrowserAudioPlayer, BrowserPlaybackError } from './browserAudioPlayer'
import { SpeechQueue } from './audioQueue'
import { markVoicePerf } from '../utils/voicePerf'
import type { PlaybackTarget, ResponseId, SegmentCompletion, SpeechStage } from '../types/speech'

/**
 * ARIA's voice for one chat reply at a time. Independent of React so it can be
 * tested without a DOM; `useAvatarSpeech` is a thin wrapper around it.
 *
 *   speak(text)
 *     -> prepare text -> split into sentence segments (a short reply is ONE segment)
 *     -> for each segment, in order:
 *          Gemini TTS (one request per segment, the next one fetched while this one plays)
 *          -> validated PCM
 *          -> avatar (when connected AND its audio channel is available)
 *             or the browser (same audio, WAV in an <audio> element)
 *
 * Stages:  idle -> generating_audio <-> speaking -> completed
 *                        \-> error        \-> interrupted (Stop)
 *
 * Rules:
 *  - one response at a time; a new `speak()` cancels the old one first (queue cleared,
 *    requests aborted, avatar interrupted, browser audio stopped) and only then starts;
 *  - everything async is checked against the current response, so stale results
 *    (a TTS answer or playback end that arrives after a cancel) change nothing;
 *  - a segment that fails is skipped; the others are unaffected. A failure that would
 *    repeat for every segment (key, quota, network) or two failures in a row stop the response;
 *  - the target is decided per segment: avatar when it can take audio now, otherwise the
 *    browser. If the avatar is lost mid-response, the rest continues in the browser;
 *    no segment is played twice and none is played on both;
 *  - the full reply text always stays in the chat; text that cannot be spoken because
 *    of the limits is reported, never dropped quietly;
 *  - the server-side Gemini request cannot be cancelled: aborting only drops the
 *    browser's wait for it.
 */

export type { SpeechStage, VoiceStage, PlaybackTarget } from '../types/speech'

export interface SpeechSnapshot {
  stage: SpeechStage
  /** The application-owned ID of the response in progress (or just finished). */
  responseId: ResponseId | null
  /** The chat message being voiced. */
  messageId: string | null
  /** Where the current segment plays. Null while audio is still being generated. */
  target: PlaybackTarget | null
  /** 1-based number of the segment in progress, and how many there are. */
  segmentNumber: number
  segmentCount: number
  /** Set while the stage is `error`. */
  error: string | null
  /** Non-error information (fallback in use, part of the reply not spoken, ...). */
  notice: string | null
}

export interface SpeechControllerOptions {
  /** How long the transient `interrupted` stage is shown. */
  interruptedDisplayMs: number
  /** Stop the response after this many failed segments in a row. */
  maxConsecutiveFailures: number
  avatar: Partial<AvatarPlaybackOptions>
}

export interface SpeechControllerDependencies {
  /** The avatar's audio port (the existing LiveAvatar session; nothing new is opened). */
  avatar: AvatarAudioPort
  /** True when the avatar session is CONNECTED. */
  isAvatarConnected: () => boolean
  synthesize: (
    text: string,
    signal: AbortSignal,
    meta?: { messageId: string; segmentIndex: number; prepared: boolean }
  ) => Promise<AvatarAudio>
  browserPlayer?: BrowserAudioPlayer
  /** Fired when ARIA starts / stops producing speech (used to pause the microphone). */
  onSpeakingStart?: () => void
  onSpeakingEnd?: () => void
  limits?: Partial<SegmentLimits>
  options?: Partial<SpeechControllerOptions>
}

const DEFAULT_OPTIONS: SpeechControllerOptions = {
  interruptedDisplayMs: 800,
  maxConsecutiveFailures: 2,
  avatar: {},
}

const GENERIC_FAILURE = 'Something went wrong while making ARIA speak. Please try again.'

export const AVATAR_CHANNEL_NOTICE = "The avatar's audio channel is unavailable, so ARIA is speaking through your browser."
export const AVATAR_LOST_NOTICE = 'The avatar disconnected, so ARIA is finishing the reply through your browser.'

/** Failures that would repeat for every segment: no point trying the rest. */
const FATAL_CODES = new Set([
  'TTS_AUTH_FAILED',
  'TTS_QUOTA_EXCEEDED',
  'TTS_MODEL_UNAVAILABLE',
  'SERVER_NOT_CONFIGURED',
  'NETWORK_ERROR',
  'TTS_UNREACHABLE',
  'AUTOPLAY_BLOCKED',
])

const failureCode = (failure: unknown): string =>
  failure instanceof SpeechGenerationError ||
  failure instanceof AudioProcessingError ||
  failure instanceof AvatarAudioError ||
  failure instanceof BrowserPlaybackError
    ? failure.code
    : 'UNEXPECTED'

/** Turns a failure into a user-safe message. Only our own error types carry one. */
function describeFailure(failure: unknown): string {
  if (failure instanceof SpeechGenerationError || failure instanceof AudioProcessingError) {
    return `Could not generate ARIA's voice: ${failure.message}`
  }
  if (failure instanceof AvatarAudioError || failure instanceof BrowserPlaybackError) return failure.message
  return GENERIC_FAILURE
}

/** Everything that belongs to one response; replaced as a whole when a new one starts. */
interface Run {
  id: ResponseId
  messageId: string
  queue: SpeechQueue
  texts: string[]
  /** Aborts the TTS requests (and everything else) of this response. */
  abort: AbortController
  /** Aborts the segment being played. */
  segmentAbort: AbortController | null
  segmentTarget: PlaybackTarget | null
  /** After the avatar was lost or refused audio, everything remaining goes to the browser. */
  forceBrowser: boolean
  notices: string[]
  loggedChannelFallback: boolean
}

type SegmentResult = 'done' | 'failed' | 'stale' | 'fatal'

export class SpeechResponseController {
  private snapshot: SpeechSnapshot = {
    stage: 'idle',
    responseId: null,
    messageId: null,
    target: null,
    segmentNumber: 0,
    segmentCount: 0,
    error: null,
    notice: null,
  }
  private readonly listeners = new Set<() => void>()
  private readonly deps: SpeechControllerDependencies
  private readonly options: SpeechControllerOptions
  private readonly avatarPlayback: AvatarPlayback
  private readonly browser: BrowserAudioPlayer

  private run: Run | null = null
  private responseCounter = 0
  private interruptedTimer: ReturnType<typeof setTimeout> | null = null
  private speakingNotified = false

  constructor(deps: SpeechControllerDependencies) {
    this.deps = deps
    this.options = { ...DEFAULT_OPTIONS, ...deps.options }
    this.avatarPlayback = new AvatarPlayback(deps.avatar, this.options.avatar)
    this.browser = deps.browserPlayer ?? new BrowserAudioPlayer()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): SpeechSnapshot => this.snapshot

  /** Starts listening to the avatar's speech events. Returns the cleanup (Strict-Mode safe). */
  attach(): () => void {
    return this.avatarPlayback.attach()
  }

  private update(next: Partial<SpeechSnapshot>): void {
    const merged = { ...this.snapshot, ...next }
    const keys = Object.keys(merged) as (keyof SpeechSnapshot)[]
    if (keys.every((key) => merged[key] === this.snapshot[key])) return
    this.snapshot = merged
    this.listeners.forEach((listener) => listener())
  }

  private isActive(): boolean {
    return this.snapshot.stage === 'generating_audio' || this.snapshot.stage === 'speaking'
  }

  private isCurrent(run: Run): boolean {
    return this.run === run && !run.abort.signal.aborted
  }

  private notifyStart(): void {
    if (this.speakingNotified) return
    this.speakingNotified = true
    this.deps.onSpeakingStart?.()
  }

  private notifyEnd(): void {
    if (!this.speakingNotified) return
    this.speakingNotified = false
    this.deps.onSpeakingEnd?.()
  }

  private clearInterruptedTimer(): void {
    if (this.interruptedTimer) clearTimeout(this.interruptedTimer)
    this.interruptedTimer = null
  }

  private addNotice(run: Run, notice: string): void {
    if (run.notices.includes(notice)) return // already shown (or dismissed by the user): do not bring it back
    run.notices.push(notice)
    if (this.isCurrent(run)) this.update({ notice: run.notices.join(' ') })
  }

  /**
   * Cancels `run` completely and synchronously: queue cleared, requests aborted, avatar
   * interrupted (if audio was sent), browser audio stopped. Afterwards nothing the run
   * still has in flight can change any state.
   */
  private cancelRun(run: Run): void {
    run.queue.cancel()
    run.abort.abort()
    run.segmentAbort?.abort()
    run.segmentAbort = null
    run.segmentTarget = null
    if (this.run === run) this.run = null
  }

  /** Voices `text` for `messageId`. Resolves when the whole response has finished, failed or been cancelled. */
  async speak(text: string, messageId: string): Promise<void> {
    const speechText = prepareSpeechText(text)
    if (!speechText) return // nothing to say: no audio, no request

    // A new response replaces whatever is happening, and is only started once the old one is cancelled.
    this.clearInterruptedTimer()
    if (this.run) this.cancelRun(this.run)
    this.browser.stop()

    const segmented = segmentText(speechText, { ...DEFAULT_SEGMENT_LIMITS, ...this.deps.limits })
    const id = `resp-${++this.responseCounter}`
    const run: Run = {
      id,
      messageId,
      queue: new SpeechQueue(id, segmented.segments),
      texts: segmented.segments,
      abort: new AbortController(),
      segmentAbort: null,
      segmentTarget: null,
      forceBrowser: false,
      notices: [],
      loggedChannelFallback: false,
    }
    if (segmented.omittedSegments > 0) {
      run.notices.push(
        `This reply is long, so ARIA speaks only the first part of it (${segmented.segments.length} of ${segmented.segments.length + segmented.omittedSegments} sections). The full text is in the chat.`
      )
    }
    this.run = run
    console.info(
      `[speech] ${id}: ${segmented.segments.length} segment(s), ${segmented.totalChars} chars` +
        (segmented.omittedSegments > 0 ? `, ${segmented.omittedSegments} omitted (limits)` : '')
    )
    this.update({
      stage: 'generating_audio',
      responseId: id,
      messageId,
      target: null,
      segmentNumber: 1,
      segmentCount: segmented.segments.length,
      error: null,
      notice: run.notices.length > 0 ? run.notices.join(' ') : null,
    })
    this.notifyStart()

    await this.process(run)
  }

  private async process(run: Run): Promise<void> {
    const { queue, texts } = run
    const total = texts.length
    const synthesis = new Map<number, Promise<AvatarAudio>>()
    const ready = new Set<number>()

    const startSynthesis = (index: number): void => {
      if (index >= total || synthesis.has(index)) return
      queue.setStage(queue.segments[index].id, 'generating')
      const promise = this.deps.synthesize(texts[index], run.abort.signal, {
        messageId: run.messageId,
        segmentIndex: index,
        prepared: true,
      })
      promise.then(
        () => ready.add(index),
        () => undefined // the failure is handled where the result is awaited
      )
      synthesis.set(index, promise)
    }

    let consecutiveFailures = 0
    let spoken = 0
    let firstFailure: string | null = null

    startSynthesis(0)
    for (let index = 0; index < total; index += 1) {
      if (!this.isCurrent(run)) return
      const segmentId = queue.segments[index].id
      this.update({ segmentNumber: index + 1 })

      let audio: AvatarAudio | null = null
      let failure: unknown = null
      try {
        startSynthesis(index)
        if (!ready.has(index)) this.update({ stage: 'generating_audio', target: null })
        audio = await (synthesis.get(index) as Promise<AvatarAudio>)
      } catch (caught) {
        if (!this.isCurrent(run) || isAbortError(caught)) return
        failure = caught
      }
      if (!this.isCurrent(run)) return

      let result: SegmentResult
      if (audio) {
        queue.setStage(segmentId, 'ready')
        startSynthesis(index + 1) // fetch the next one while this one plays
        result = await this.playSegment(run, index, audio)
      } else {
        queue.fail(segmentId, describeFailure(failure))
        console.warn(`[speech] ${run.id}: segment ${index + 1}/${total} could not be generated (${failureCode(failure)})`)
        result = FATAL_CODES.has(failureCode(failure)) ? 'fatal' : 'failed'
      }

      if (result === 'stale') return
      if (result === 'done') {
        spoken += 1
        consecutiveFailures = 0
      } else {
        consecutiveFailures += 1
        const message = queue.segments[index].error
        firstFailure = firstFailure ?? message
        if (result === 'fatal' || consecutiveFailures >= this.options.maxConsecutiveFailures) {
          this.finishWithError(run, message ?? GENERIC_FAILURE)
          return
        }
      }
    }

    if (!this.isCurrent(run)) return
    const summary = queue.summary()
    if (spoken === 0) {
      this.finishWithError(run, firstFailure ?? GENERIC_FAILURE)
      return
    }
    if (summary.failed > 0) {
      this.addNotice(
        run,
        `${summary.failed} of ${summary.total} sections of the reply could not be spoken. The full text is in the chat.`
      )
    }
    console.info(`[speech] ${run.id}: completed (${summary.completed} spoken, ${summary.failed} failed)`)
    this.run = null
    this.update({ stage: 'completed', target: null, error: null })
    this.notifyEnd()
  }

  /** Where the next segment should play. Avatar only when it can take audio right now. */
  private chooseTarget(run: Run): PlaybackTarget {
    if (run.forceBrowser || !this.deps.isAvatarConnected()) return 'browser' // normal: avatar off
    const channel = this.avatarPlayback.channelStatus()
    if (channel.available) return 'avatar'
    if (!run.loggedChannelFallback) {
      run.loggedChannelFallback = true
      console.warn(`[speech] ${run.id}: the avatar is connected but its audio channel is unavailable (${channel.reason}); using the browser`)
    }
    this.addNotice(run, AVATAR_CHANNEL_NOTICE)
    return 'browser'
  }

  private async playSegment(run: Run, index: number, audio: AvatarAudio): Promise<SegmentResult> {
    const { queue } = run
    const segmentId = queue.segments[index].id

    // At most two attempts: the avatar, then (if it cannot take the audio) the browser with the SAME audio.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!this.isCurrent(run)) return 'stale'
      const target = this.chooseTarget(run)
      if (!queue.startPlaying(segmentId, target)) return 'stale'

      const controller = new AbortController()
      run.segmentAbort = controller
      run.segmentTarget = target
      const markSubmitted = () => {
        if (this.isCurrent(run) && run.segmentAbort === controller) {
          markVoicePerf(run.messageId, 'audioTransmissionStarted')
        }
      }
      const markSpeaking = () => {
        if (this.isCurrent(run) && run.segmentAbort === controller) {
          markVoicePerf(run.messageId, 'firstSpeechStarted')
          this.update({ stage: 'speaking', target })
        }
      }

      let completion: SegmentCompletion
      try {
        if (target === 'avatar') {
          completion = await this.avatarPlayback.play(audio, controller.signal, markSubmitted, markSpeaking)
        } else {
          markSubmitted()
          completion = await this.browser.play(audio, controller.signal, markSpeaking)
        }
      } catch (failure) {
        if (!this.isCurrent(run)) return 'stale'
        run.segmentAbort = null
        run.segmentTarget = null

        if (failure instanceof AvatarPlaybackLostError) {
          // The avatar went away mid-segment: replay THIS segment in the browser (from memory, no new TTS).
          console.warn(`[speech] ${run.id}: the avatar was lost during segment ${index + 1}; continuing in the browser`)
          run.forceBrowser = true
          queue.requeue(segmentId)
          continue
        }
        if (isAbortError(failure)) return 'stale'

        if (failure instanceof AvatarAudioError && failure.code !== 'AUTOPLAY_BLOCKED') {
          // The avatar could not take the audio (channel closed, send failed): same audio, browser.
          console.warn(`[speech] ${run.id}: avatar audio failed (${failure.code}); using the browser for the rest`)
          run.forceBrowser = true
          this.addNotice(run, AVATAR_CHANNEL_NOTICE)
          queue.requeue(segmentId)
          continue
        }

        console.warn(`[speech] ${run.id}: segment ${index + 1} playback failed (${failureCode(failure)})`)
        queue.fail(segmentId, describeFailure(failure))
        return FATAL_CODES.has(failureCode(failure)) ? 'fatal' : 'failed'
      }

      if (!this.isCurrent(run)) return 'stale'
      run.segmentAbort = null
      run.segmentTarget = null
      queue.complete(segmentId, completion)
      console.info(`[speech] ${run.id}: segment ${index + 1}/${queue.length} finished on the ${target} (${completion})`)
      return 'done'
    }

    // Both attempts ended in a fallback request: should not happen, but never leave a segment dangling.
    queue.fail(segmentId, GENERIC_FAILURE)
    return 'failed'
  }

  private finishWithError(run: Run, message: string): void {
    if (!this.isCurrent(run)) return
    this.cancelRun(run)
    this.update({ stage: 'error', target: null, error: message })
    this.notifyEnd()
  }

  /** Stop button, Clear and similar: ends the current response now. Does nothing when idle. */
  stop(): void {
    const run = this.run
    if (!run || !this.isActive()) return
    this.cancelRun(run)
    this.browser.stop()
    this.update({ stage: 'interrupted', target: null, error: null })
    this.interruptedTimer = setTimeout(() => {
      if (this.snapshot.stage === 'interrupted') this.update({ stage: 'idle', responseId: null, messageId: null, notice: null })
    }, this.options.interruptedDisplayMs)
    this.notifyEnd()
  }

  /**
   * The avatar session ended (Stop Avatar, Sandbox timeout, lost connection). Whatever was
   * being sent to it is stopped, and the rest of the response continues in the browser.
   * Nothing already finished is played again.
   */
  avatarDisconnected(): void {
    const run = this.run
    if (!run || !this.isActive()) return
    run.forceBrowser = true
    if (run.segmentTarget === 'avatar') {
      this.addNotice(run, AVATAR_LOST_NOTICE)
      run.segmentAbort?.abort(new AvatarPlaybackLostError())
    }
  }

  /** Dismisses the error and any notice. */
  clearError(): void {
    if (this.isActive()) {
      this.update({ error: null, notice: null })
      return
    }
    this.clearInterruptedTimer()
    this.update({ stage: 'idle', responseId: null, messageId: null, target: null, error: null, notice: null })
  }

  /** Releases timers, requests and audio. Safe to call repeatedly; the controller can be used again afterwards. */
  dispose(): void {
    this.clearInterruptedTimer()
    if (this.run) this.cancelRun(this.run)
    this.browser.stop()
    this.speakingNotified = false
  }
}
