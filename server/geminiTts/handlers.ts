import { HttpError, errorResponse, guardRequest, jsonResponse, readJsonObject } from '../liveavatar/http.js'
import { readGeminiApiKey, readTtsModel, readTtsVoice } from './config.js'
import { REQUESTED_MIME_TYPE, TTS_SAMPLE_RATE, generateSpeech } from './geminiTtsApi.js'

/**
 * POST /api/gemini-tts  { text } -> { audio, mimeType, requestedMimeType, sampleRate, model }
 *
 * Turns the assistant's reply into speech with the existing Gemini API key. The
 * key, the model and the voice come from the server environment only; the
 * browser sends text and nothing else. `audio` is Base64 exactly as Gemini
 * returned it and `mimeType` is what Gemini reported (null if it reported none),
 * so the browser can validate and convert it before it reaches the avatar.
 *
 * `createSpeechHandler` takes the environment and `fetch` so tests can run it
 * against mocks without any network access.
 */

type Env = Record<string, string | undefined>

export interface SpeechHandlerDependencies {
  env?: Env
  fetcher?: typeof fetch
}

/** Longest reply that is spoken in one piece (see MAX_AUDIO_BASE64_CHARS for the audio side). */
export const MAX_TTS_TEXT_CHARS = 1_500
/** Room for 1,500 characters of any script plus the JSON wrapper. */
const MAX_REQUEST_BYTES = 16 * 1024

function readText(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_TEXT', 'The text to speak must be a string.')
  }
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ').trim()
  if (!text) {
    throw new HttpError(400, 'EMPTY_TEXT', 'There is no text to speak.')
  }
  if (text.length > MAX_TTS_TEXT_CHARS) {
    throw new HttpError(
      413,
      'TEXT_TOO_LONG',
      `This reply is too long to speak (more than ${MAX_TTS_TEXT_CHARS} characters). The text answer is still shown.`
    )
  }
  return text
}

export function createSpeechHandler({ env = process.env, fetcher = fetch }: SpeechHandlerDependencies = {}) {
  return async (request: Request): Promise<Response> => {
    try {
      guardRequest(request, 'POST')
      const body = await readJsonObject(request, MAX_REQUEST_BYTES)
      const text = readText(body.text)

      const apiKey = readGeminiApiKey(env)
      const model = readTtsModel(env)
      const voice = readTtsVoice(env)

      const speech = await generateSpeech({ apiKey, model, voice, text }, fetcher)
      return jsonResponse(200, {
        audio: speech.audio,
        mimeType: speech.mimeType,
        requestedMimeType: REQUESTED_MIME_TYPE,
        sampleRate: TTS_SAMPLE_RATE,
        model,
      })
    } catch (error) {
      if (error instanceof HttpError) {
        // Only the code is logged: never the text, the key or the upstream body.
        if (error.status >= 500) console.warn(`[gemini-tts] request failed: ${error.code}`)
        return errorResponse(error, error.status === 405 ? { Allow: 'POST' } : {})
      }
      console.error('[gemini-tts] request failed unexpectedly')
      return errorResponse(new HttpError(500, 'INTERNAL_ERROR', 'Something went wrong while generating speech.'))
    }
  }
}

export const handleSpeech = createSpeechHandler()
