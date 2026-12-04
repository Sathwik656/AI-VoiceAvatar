import { HttpError } from '../liveavatar/http.js'

type Env = Record<string, string | undefined>

/** Preferred model (documented by Google as "Gemini 3.8 Flash-Lite TTS"). Override with GEMINI_TTS_MODEL. */
export const DEFAULT_TTS_MODEL = 'gemini-3.8-flash-lite-tts'
/** A prebuilt Gemini voice. Override with GEMINI_TTS_VOICE. */
export const DEFAULT_TTS_VOICE = 'Kore'

const notConfigured = (message: string) => new HttpError(500, 'SERVER_NOT_CONFIGURED', message)

// Only plain identifiers: the model goes into the request body and the voice into
// a JSON field, and neither is ever taken from the browser.
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const VOICE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/**
 * Reads the Gemini API key on the server. It is never returned, logged or sent
 * to the browser by this endpoint.
 *
 * `GEMINI_API_KEY` (server-only, no `VITE_` prefix) is preferred. The project's
 * existing Gemini key is `VITE_GEMINI_API_KEY` (used by the chat code in the
 * browser), so it is accepted as a fallback to reuse the same key. Add
 * `GEMINI_API_KEY` for production so the key can be removed from the browser
 * bundle later.
 *
 * Error messages name the variables but never include their values.
 */
export function readGeminiApiKey(env: Env = process.env): string {
  const apiKey = env.GEMINI_API_KEY?.trim() || env.VITE_GEMINI_API_KEY?.trim()
  if (!apiKey) {
    throw notConfigured(
      'Text-to-speech is not configured on the server. Missing environment variable: GEMINI_API_KEY (or VITE_GEMINI_API_KEY).'
    )
  }
  return apiKey
}

export function readTtsModel(env: Env = process.env): string {
  const model = env.GEMINI_TTS_MODEL?.trim() || DEFAULT_TTS_MODEL
  if (!MODEL_PATTERN.test(model)) {
    throw notConfigured('The GEMINI_TTS_MODEL environment variable is not a valid model ID.')
  }
  return model
}

export function readTtsVoice(env: Env = process.env): string {
  const voice = env.GEMINI_TTS_VOICE?.trim() || DEFAULT_TTS_VOICE
  if (!VOICE_PATTERN.test(voice)) {
    throw notConfigured('The GEMINI_TTS_VOICE environment variable is not a valid voice name.')
  }
  return voice
}
