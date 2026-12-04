import type { SpeechStage } from '../types/speech'
import { pickVoice, WEB_SPEECH_DEFAULTS, type SpeechPort } from './webSpeechService'

/**
 * Speaks ARIA's replies with the browser's own voice (Web Speech API). Independent of
 * React and of LiveAvatar; `useWebSpeech` is a thin wrapper around it.
 *
 *   speak(text) -> SpeechSynthesisUtterance(text, en-US, rate 1, pitch 1, volume 1)
 *              -> speechSynthesis.speak()          (no avatar, no Gemini request)
 *
 * Stages: idle -> speaking -> completed | error | interrupted (-> idle after a moment)
 *
 * Rules:
 *  - one utterance at a time. A new reply cancels the old one first (the browser's
 *    queue is shared by the whole page), and events from the old utterance are ignored;
 *  - `stop()` only acts while this controller is speaking, so the other provider's
 *    speech and the Gemini path are never touched by it;
 *  - the microphone is paused from the start of speech until it ends, is cancelled or fails;
 *  - a utterance the browser never finishes ends by a watchdog, so the state is never stuck.
 */

export interface WebSpeechSnapshot {
  stage: SpeechStage
  /** The chat message being spoken (or whose speech just failed or was interrupted). */
  messageId: string | null
  /** Set while the stage is `error`. */
  error: string | null
}

export interface WebSpeechControllerOptions {
  port: SpeechPort
  onSpeakingStart?: () => void
  onSpeakingEnd?: () => void
  /** How long the transient `interrupted` stage is shown. */
  interruptedDisplayMs?: number
  /** Longest time one reply may take before the watchdog ends it. */
  watchdogMs?: (text: string) => number
}

export const WEB_SPEECH_UNSUPPORTED_MESSAGE =
  'Web Speech API is not supported in this browser. Use Chrome, Edge or Safari, or switch the voice output back to Gemini TTS.'

const GENERIC_FAILURE = 'Browser speech output failed. Try again, or switch the voice output to Gemini TTS.'
/** Codes the browser reports when speech is cancelled rather than failing. */
const CANCELLED_CODES = new Set(['interrupted', 'canceled'])

/** A user-safe message for a browser error code. */
export function describeWebSpeechError(code: string): string {
  switch (code) {
    case 'not-allowed':
      return 'The browser blocked speech output. Click on the page and try again.'
    case 'synthesis-unavailable':
    case 'synthesis-failed':
      return 'The browser could not generate speech. Try again, or switch the voice output to Gemini TTS.'
    case 'language-unavailable':
    case 'voice-unavailable':
      return 'This browser has no English voice available for speech output.'
    case 'network':
      return "The browser's voice needs an internet connection and could not reach its speech service."
    case 'audio-busy':
      return 'The audio device is busy. Try again in a moment.'
    default:
      return GENERIC_FAILURE
  }
}

/** Generous upper bound: about 10 characters a second, plus 5 seconds. */
const defaultWatchdogMs = (text: string) => text.length * 100 + 5_000

export class WebSpeechController {
  private snapshot: WebSpeechSnapshot = { stage: 'idle', messageId: null, error: null }
  private readonly listeners = new Set<() => void>()
  private readonly options: Required<Omit<WebSpeechControllerOptions, 'port' | 'onSpeakingStart' | 'onSpeakingEnd'>>
  private readonly port: SpeechPort
  private readonly onSpeakingStart?: () => void
  private readonly onSpeakingEnd?: () => void

  /** Incremented whenever the utterance in progress is replaced, stopped, finished or disposed. */
  private generation = 0
  /** True from the start of speech until it has ended for any reason. */
  private running = false
  /** Whether the owner (the microphone) has been told that speech started. */
  private notified = false
  private interruptedTimer: ReturnType<typeof setTimeout> | null = null
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: WebSpeechControllerOptions) {
    this.port = options.port
    this.onSpeakingStart = options.onSpeakingStart
    this.onSpeakingEnd = options.onSpeakingEnd
    this.options = {
      interruptedDisplayMs: options.interruptedDisplayMs ?? 800,
      watchdogMs: options.watchdogMs ?? defaultWatchdogMs,
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): WebSpeechSnapshot => this.snapshot

  /** Speaks `text` (exactly as given) for `messageId`. Replaces any reply still being spoken. */
  speak(text: string, messageId: string): void {
    if (!text.trim()) return // nothing to say: no utterance

    const generation = ++this.generation
    this.clearTimers()

    if (!this.port.isSupported) {
      this.update({ stage: 'error', messageId, error: WEB_SPEECH_UNSUPPORTED_MESSAGE })
      return
    }

    // The browser's queue is shared: cancel whatever it is still saying. Events from that
    // utterance arrive with an old generation and are ignored.
    this.port.cancel()
    this.running = true
    this.notifyStart()
    this.update({ stage: 'speaking', messageId, error: null })

    const voice = pickVoice(this.port.voices(), WEB_SPEECH_DEFAULTS.lang)
    try {
      this.port.speak({
        text,
        lang: WEB_SPEECH_DEFAULTS.lang,
        rate: WEB_SPEECH_DEFAULTS.rate,
        pitch: WEB_SPEECH_DEFAULTS.pitch,
        volume: WEB_SPEECH_DEFAULTS.volume,
        voice,
        onStart: () => {
          if (generation === this.generation) console.info(`[web-speech] speaking${voice ? ` with ${voice.name}` : ' with the browser default voice'}`)
        },
        onEnd: () => this.settle(generation, 'completed'),
        onError: (code) => this.handleError(generation, code),
      })
    } catch {
      console.warn('[web-speech] the browser refused the utterance')
      this.settle(generation, 'error', GENERIC_FAILURE)
      return
    }

    this.watchdogTimer = setTimeout(() => {
      if (generation !== this.generation) return
      console.warn('[web-speech] the browser did not report the end of the reply; stopping it')
      this.port.cancel()
      this.settle(generation, 'error', 'The browser stopped responding while speaking. Try again.')
    }, this.options.watchdogMs(text))
  }

  /** Stop button, Clear and similar. Does nothing unless this controller is speaking. */
  stop(): void {
    if (!this.running) return
    this.generation += 1
    this.clearTimers()
    this.port.cancel()
    this.running = false
    this.notifyEnd()
    this.update({ stage: 'interrupted', error: null })
    this.scheduleIdle()
  }

  /** Dismisses an error (and does nothing else). */
  clearError(): void {
    if (this.snapshot.stage === 'error') this.update({ stage: 'idle', messageId: null, error: null })
  }

  /** The page or the owner is going away: stops speech, releases timers, tells nobody. Safe to repeat. */
  dispose(): void {
    this.generation += 1
    this.clearTimers()
    if (this.running) {
      this.port.cancel()
      this.running = false
      this.notifyEnd()
    }
    this.update({ stage: 'idle', messageId: null, error: null })
  }

  private handleError(generation: number, code: string): void {
    if (generation !== this.generation) return
    if (CANCELLED_CODES.has(code)) {
      // Cancelled from outside ARIA (another tab, the browser): show it as interrupted.
      this.settle(generation, 'interrupted')
      return
    }
    console.warn(`[web-speech] error: ${code}`)
    this.settle(generation, 'error', describeWebSpeechError(code))
  }

  /** Ends the utterance `generation` belongs to. Ignored if it has already been replaced or ended. */
  private settle(generation: number, stage: 'completed' | 'error' | 'interrupted', error: string | null = null): void {
    if (generation !== this.generation) return
    this.generation += 1
    this.clearTimers()
    this.running = false
    this.notifyEnd()

    if (stage === 'interrupted') {
      this.update({ stage: 'interrupted', error: null })
      this.scheduleIdle()
      return
    }
    this.update({ stage, error: stage === 'error' ? error : null })
  }

  private scheduleIdle(): void {
    this.clearInterruptedTimer()
    this.interruptedTimer = setTimeout(() => {
      this.interruptedTimer = null
      if (this.snapshot.stage === 'interrupted') this.update({ stage: 'idle', messageId: null, error: null })
    }, this.options.interruptedDisplayMs)
  }

  private clearInterruptedTimer(): void {
    if (this.interruptedTimer) clearTimeout(this.interruptedTimer)
    this.interruptedTimer = null
  }

  private clearTimers(): void {
    this.clearInterruptedTimer()
    if (this.watchdogTimer) clearTimeout(this.watchdogTimer)
    this.watchdogTimer = null
  }

  private notifyStart(): void {
    if (this.notified) return
    this.notified = true
    this.onSpeakingStart?.()
  }

  private notifyEnd(): void {
    if (!this.notified) return
    this.notified = false
    this.onSpeakingEnd?.()
  }

  private update(next: Partial<WebSpeechSnapshot>): void {
    const merged = { ...this.snapshot, ...next }
    if (merged.stage === this.snapshot.stage && merged.messageId === this.snapshot.messageId && merged.error === this.snapshot.error) return
    this.snapshot = merged
    this.listeners.forEach((listener) => listener())
  }
}
