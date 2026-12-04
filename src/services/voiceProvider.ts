/**
 * Which engine speaks ARIA's replies.
 *
 *  - `gemini`:   Gemini TTS, played by the live avatar (the existing pipeline, unchanged).
 *  - `webspeech`: the browser's own speech synthesis (Web Speech API), independent of the avatar.
 *
 * The choice is only about the voice. The text, the LLM and the conversation are the same either way.
 */
export type VoiceProvider = 'gemini' | 'webspeech'

export const DEFAULT_VOICE_PROVIDER: VoiceProvider = 'gemini'
export const VOICE_PROVIDER_STORAGE_KEY = 'aria-voice-provider'

export function isVoiceProvider(value: unknown): value is VoiceProvider {
  return value === 'gemini' || value === 'webspeech'
}

/** The other provider (used to stop the one that is not selected). */
export function otherVoiceProvider(provider: VoiceProvider): VoiceProvider {
  return provider === 'gemini' ? 'webspeech' : 'gemini'
}

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>

/** localStorage, or null when the browser does not allow access (private modes, sandboxed frames). */
function browserStorage(): KeyValueStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

/** The saved provider, or the default (Gemini TTS) when nothing valid is saved. Never throws. */
export function readStoredVoiceProvider(storage: Pick<Storage, 'getItem'> | null = browserStorage()): VoiceProvider {
  try {
    const saved = storage?.getItem(VOICE_PROVIDER_STORAGE_KEY)
    return isVoiceProvider(saved) ? saved : DEFAULT_VOICE_PROVIDER
  } catch {
    return DEFAULT_VOICE_PROVIDER
  }
}

/** Saves the provider so it survives a reload. A storage failure only means it is not remembered. */
export function storeVoiceProvider(provider: VoiceProvider, storage: Pick<Storage, 'setItem'> | null = browserStorage()): void {
  try {
    storage?.setItem(VOICE_PROVIDER_STORAGE_KEY, provider)
  } catch {
    // Not remembered after a reload; the current session still works.
  }
}
