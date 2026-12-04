/**
 * Thin wrapper around the browser's speech synthesis (Web Speech API):
 * `window.speechSynthesis` and `SpeechSynthesisUtterance`. It is the only place in
 * the app that touches them. Everything above it works with `SpeechPort`, which
 * tests replace with a fake.
 *
 * Voices: `getVoices()` is read at the moment an utterance is created. Browsers may
 * return an empty list until `voiceschanged` fires; speech never waits for that
 * event. A reply spoken before the list loads uses the browser's default voice,
 * and later replies use the English voice once it is known.
 */

export const WEB_SPEECH_DEFAULTS = { lang: 'en-US', rate: 1.1, pitch: 1.1, volume: 1 } as const

/** The part of a browser voice that is used (name is what identifies it). */
export interface BrowserVoice {
  name: string
  lang: string
}

/** Everything needed to speak one reply. Callbacks are invoked by the browser. */
export interface UtteranceSpec {
  /** The assistant reply, exactly as it was generated. */
  text: string
  lang: string
  rate: number
  pitch: number
  volume: number
  voice: BrowserVoice | null
  onStart: () => void
  onEnd: () => void
  /** The browser's error code, for example `interrupted`, `network` or `not-allowed`. */
  onError: (code: string) => void
}

export interface SpeechPort {
  readonly isSupported: boolean
  voices(): readonly BrowserVoice[]
  /** Queues one utterance. Throws only if the browser refuses it outright. */
  speak(spec: UtteranceSpec): void
  /** Stops everything the browser is saying or has queued. */
  cancel(): void
}

/** The subset of `SpeechSynthesis` this app uses. */
export interface SpeechSynthesisLike {
  speak(utterance: SpeechSynthesisUtterance): void
  cancel(): void
  getVoices(): SpeechSynthesisVoice[]
}

export type UtteranceConstructor = new (text: string) => SpeechSynthesisUtterance

interface GlobalWithSpeech {
  speechSynthesis?: SpeechSynthesisLike
  SpeechSynthesisUtterance?: UtteranceConstructor
}

const globalScope = (): GlobalWithSpeech => globalThis as unknown as GlobalWithSpeech

/** True when this browser offers speech synthesis (checked without creating anything). */
export function isWebSpeechSupported(): boolean {
  const scope = globalScope()
  return Boolean(scope.speechSynthesis && scope.SpeechSynthesisUtterance)
}

/**
 * Well-known female voice names across the common platforms: Windows (Zira, Aria, Jenny, Sonia,
 * Libby, Michelle), macOS (Samantha, Ava, Allison, Susan, Victoria, Karen, Moira, Fiona, Tessa,
 * Serena, Kate) and Chrome's Google voices. Browsers do not expose a voice's gender, so this
 * is a name-based heuristic: a voice whose name contains "female" also counts.
 */
const FEMALE_VOICE_NAMES = new Set([
  'aria', 'jenny', 'sonia', 'libby',
  'samantha', 'ava', 'allison', 'susan', 'victoria', 'karen', 'moira', 'fiona', 'tessa', 'serena', 'kate',
  'female',
])
const FEMALE_VOICE_FULL_NAMES = new Set(['google us english'])

/** True when the voice's name suggests a female voice (heuristic; see FEMALE_VOICE_NAMES). */
export function isLikelyFemaleVoice(voice: BrowserVoice): boolean {
  const name = voice.name.trim().toLowerCase()
  if (FEMALE_VOICE_FULL_NAMES.has(name)) return true
  return name.split(/[^a-z]+/).some((word) => FEMALE_VOICE_NAMES.has(word))
}

/**
 * Picks the voice for `lang`, preferring a female voice (ARIA is a female agent):
 *   1. a female voice in the exact language (en-US)
 *   2. a female voice in the same language family (en-GB, en-AU, ...)
 *   3. any voice in the exact language
 *   4. any voice in the same language family
 * Returns null when there is no voice in the language, so the browser default is used.
 */
export function pickVoice(voices: readonly BrowserVoice[], lang: string = WEB_SPEECH_DEFAULTS.lang): BrowserVoice | null {
  const normalise = (value: string) => value.replace('_', '-').toLowerCase()
  const wanted = normalise(lang)
  const language = wanted.split('-')[0]
  const isExact = (voice: BrowserVoice) => normalise(voice.lang) === wanted
  const sameFamily = voices.filter((voice) => normalise(voice.lang).split('-')[0] === language)
  return (
    sameFamily.find((voice) => isExact(voice) && isLikelyFemaleVoice(voice)) ??
    sameFamily.find((voice) => isLikelyFemaleVoice(voice)) ??
    sameFamily.find(isExact) ??
    sameFamily[0] ??
    null
  )
}

/**
 * The real port. `synth` and `Utterance` can be supplied (tests); by default the
 * browser's own objects are used. Utterances are kept referenced until they end:
 * some browsers drop an utterance that is garbage-collected and then never fire
 * `onend`, which would leave ARIA "speaking" forever.
 */
export function createBrowserSpeechPort(
  env: { synth?: SpeechSynthesisLike | null; Utterance?: UtteranceConstructor | null } = {}
): SpeechPort {
  const synth = env.synth !== undefined ? env.synth : (globalScope().speechSynthesis ?? null)
  const Utterance = env.Utterance !== undefined ? env.Utterance : (globalScope().SpeechSynthesisUtterance ?? null)
  const live = new Set<SpeechSynthesisUtterance>()

  return {
    isSupported: Boolean(synth && Utterance),

    voices() {
      return (synth?.getVoices() ?? []).map((voice) => ({ name: voice.name, lang: voice.lang }))
    },

    speak(spec) {
      if (!synth || !Utterance) throw new Error('Speech synthesis is not supported in this browser.')

      const utterance = new Utterance(spec.text)
      utterance.lang = spec.lang
      utterance.rate = spec.rate
      utterance.pitch = spec.pitch
      utterance.volume = spec.volume
      if (spec.voice) {
        const match = synth.getVoices().find((voice) => voice.name === spec.voice?.name)
        if (match) utterance.voice = match
      }

      live.add(utterance)
      const release = () => live.delete(utterance)
      utterance.onstart = () => spec.onStart()
      utterance.onend = () => {
        release()
        spec.onEnd()
      }
      utterance.onerror = (event) => {
        release()
        spec.onError(String(event.error ?? 'unknown'))
      }
      synth.speak(utterance)
    },

    cancel() {
      synth?.cancel()
      live.clear()
    },
  }
}
