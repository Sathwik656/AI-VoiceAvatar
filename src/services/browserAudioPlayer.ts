import { pcmToWav, type AvatarAudio } from '../utils/audioProcessor'
import type { SegmentCompletion } from '../types/speech'

/**
 * Plays ARIA's voice in the browser when the avatar cannot (avatar off, or its
 * audio channel unavailable). It plays the SAME Gemini audio that would have gone
 * to the avatar: the validated PCM is wrapped in a WAV header, turned into a Blob
 * URL and played through an <audio> element. The browser's speech synthesis is
 * not involved.
 *
 *  - one segment at a time: starting a segment first stops and releases the last;
 *  - the Blob URL is revoked and the element released when a segment ends, fails
 *    or is stopped;
 *  - autoplay refusal and playback errors are reported as BrowserPlaybackError.
 */

export type BrowserPlaybackErrorCode = 'AUTOPLAY_BLOCKED' | 'PLAYBACK_FAILED'

export class BrowserPlaybackError extends Error {
  readonly code: BrowserPlaybackErrorCode

  constructor(code: BrowserPlaybackErrorCode, message: string) {
    super(message)
    this.name = 'BrowserPlaybackError'
    this.code = code
  }
}

/** The part of HTMLAudioElement that is used (so tests can supply a fake). */
export interface AudioElementLike {
  src: string
  preload: string
  play(): Promise<void>
  pause(): void
  load(): void
  removeAttribute(name: string): void
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

export interface BrowserAudioPlayerDependencies {
  createAudio: () => AudioElementLike
  createObjectUrl: (blob: Blob) => string
  revokeObjectUrl: (url: string) => void
  /** Extra time after the audio's duration before playback counts as stuck. */
  watchdogGraceMs: number
}

const defaultDependencies = (): BrowserAudioPlayerDependencies => ({
  createAudio: () => new Audio() as unknown as AudioElementLike,
  createObjectUrl: (blob) => URL.createObjectURL(blob),
  revokeObjectUrl: (url) => URL.revokeObjectURL(url),
  watchdogGraceMs: 5_000,
})

const abortError = () => new DOMException('Playback was cancelled.', 'AbortError')

interface ActivePlayback {
  /** Rejects the pending playback with AbortError and releases everything. Idempotent. */
  cancel: () => void
}

export class BrowserAudioPlayer {
  private readonly deps: BrowserAudioPlayerDependencies
  private active: ActivePlayback | null = null

  constructor(deps: Partial<BrowserAudioPlayerDependencies> = {}) {
    this.deps = { ...defaultDependencies(), ...deps }
  }

  get isPlaying(): boolean {
    return this.active !== null
  }

  /**
   * Plays one segment. Resolves when it has ended; `onPlaying` fires once the browser
   * has actually started it. Rejects with AbortError when stopped or `signal` aborts.
   */
  play(audio: AvatarAudio, signal: AbortSignal, onPlaying: () => void): Promise<SegmentCompletion> {
    // Never two at once: whatever is still playing is stopped and released first.
    this.stop()
    if (signal.aborted) return Promise.reject(abortError())

    const url = this.deps.createObjectUrl(new Blob([pcmToWav(audio.pcm) as BlobPart], { type: 'audio/wav' }))
    const element = this.deps.createAudio()
    element.preload = 'auto'

    return new Promise<SegmentCompletion>((resolve, reject) => {
      let done = false
      let watchdog: ReturnType<typeof setTimeout> | null = null

      const release = () => {
        if (watchdog) clearTimeout(watchdog)
        element.removeEventListener('ended', onEnded)
        element.removeEventListener('error', onError)
        signal.removeEventListener('abort', onAbort)
        try {
          element.pause()
          element.removeAttribute('src')
          element.load()
        } catch {
          // The element is being thrown away anyway.
        }
        this.deps.revokeObjectUrl(url)
        if (this.active === playback) this.active = null
      }
      const finish = (settle: () => void) => {
        if (done) return
        done = true
        release()
        settle()
      }
      const onEnded = () => finish(() => resolve('confirmed'))
      const onError = () => finish(() => reject(new BrowserPlaybackError('PLAYBACK_FAILED', 'The browser could not play the generated audio.')))
      const onAbort = () => finish(() => reject(abortError()))
      const playback: ActivePlayback = { cancel: onAbort }

      this.active = playback
      element.addEventListener('ended', onEnded)
      element.addEventListener('error', onError)
      signal.addEventListener('abort', onAbort, { once: true })
      watchdog = setTimeout(
        () => finish(() => reject(new BrowserPlaybackError('PLAYBACK_FAILED', 'The audio did not finish playing in time.'))),
        audio.durationMs + this.deps.watchdogGraceMs
      )

      element.src = url
      element.play().then(
        () => {
          if (!done) onPlaying()
        },
        (failure: unknown) => {
          const name = failure instanceof Error ? failure.name : ''
          if (name === 'NotAllowedError') {
            finish(() =>
              reject(new BrowserPlaybackError('AUTOPLAY_BLOCKED', 'Your browser blocked audio playback. Click anywhere on the page, then use Speak again.'))
            )
          } else if (name === 'AbortError') {
            finish(() => reject(abortError())) // pause() or a new source interrupted play()
          } else {
            finish(() => reject(new BrowserPlaybackError('PLAYBACK_FAILED', 'The browser could not play the generated audio.')))
          }
        }
      )
    })
  }

  /** Stops the segment in progress (its promise rejects with AbortError) and releases its resources. */
  stop(): void {
    this.active?.cancel()
  }
}
