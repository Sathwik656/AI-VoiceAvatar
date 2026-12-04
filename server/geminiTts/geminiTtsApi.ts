import { HttpError } from '../liveavatar/http.js'

/**
 * Gemini speech generation through the Interactions API, as documented at
 * https://ai.google.dev/gemini-api/docs/speech-generation (single speaker).
 *
 * The request asks for headerless 16-bit PCM at 24 kHz (`audio/l16`), the format
 * the LiveAvatar LITE `agent.speak` event takes (after Base64 encoding). Gemini's
 * unary default is a WAV file; the browser-side audio processor still handles a
 * WAV answer correctly, so the endpoint reports whatever MIME type came back.
 */
export const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions'
export const REQUESTED_MIME_TYPE = 'audio/l16'
export const TTS_SAMPLE_RATE = 24_000

const REQUEST_TIMEOUT_MS = 30_000

/**
 * Vercel serverless functions cannot return a body above 4.5 MB. The audio is
 * returned as Base64 inside JSON, so this keeps the whole response under it
 * (about 60 seconds of speech).
 */
export const MAX_AUDIO_BASE64_CHARS = 4_000_000

export interface SpeechRequest {
  apiKey: string
  model: string
  voice: string
  text: string
}

export interface SpeechResult {
  /** Base64 audio exactly as Gemini returned it. */
  audio: string
  /** The MIME type Gemini reported for the audio, or null when it did not report one. */
  mimeType: string | null
}

type Fetcher = typeof fetch

/** Removes control characters and any copy of a secret, and bounds the length. */
function safeDetail(message: unknown, secrets: readonly string[]): string {
  if (typeof message !== 'string') return ''
  let cleaned = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  for (const secret of secrets) {
    if (secret) cleaned = cleaned.split(secret).join('[redacted]')
  }
  return cleaned.slice(0, 200)
}

/** Finds the last `{ type: 'audio', data: <string> }` block anywhere in the response. */
function findAudioBlock(node: unknown, depth = 0): { data: string; mimeType: string | null } | null {
  if (depth > 8 || typeof node !== 'object' || node === null) return null

  if (Array.isArray(node)) {
    for (let index = node.length - 1; index >= 0; index -= 1) {
      const found = findAudioBlock(node[index], depth + 1)
      if (found) return found
    }
    return null
  }

  const record = node as Record<string, unknown>
  if (record.type === 'audio' && typeof record.data === 'string' && record.data.length > 0) {
    const mime = record.mime_type ?? record.mimeType
    return { data: record.data, mimeType: typeof mime === 'string' && mime.trim() ? mime.trim() : null }
  }
  for (const key of Object.keys(record).reverse()) {
    const found = findAudioBlock(record[key], depth + 1)
    if (found) return found
  }
  return null
}

function upstreamError(status: number, model: string, detail: string): HttpError {
  const suffix = detail ? ` (${detail})` : ''
  if (status === 401 || status === 403) {
    return new HttpError(502, 'TTS_AUTH_FAILED', `Gemini rejected the API key or it has no access to text-to-speech${suffix}.`)
  }
  if (status === 404) {
    return new HttpError(
      502,
      'TTS_MODEL_UNAVAILABLE',
      `The Gemini TTS model "${model}" was not found or is not available to this API key. Set GEMINI_TTS_MODEL to a supported TTS model${suffix}.`
    )
  }
  if (status === 429) {
    return new HttpError(429, 'TTS_QUOTA_EXCEEDED', 'The Gemini text-to-speech quota or rate limit was reached. Please try again later.')
  }
  if (status === 400 || status === 422) {
    return new HttpError(502, 'TTS_REQUEST_REJECTED', `Gemini rejected the speech request${suffix}.`)
  }
  return new HttpError(502, 'TTS_UPSTREAM_ERROR', `Gemini text-to-speech failed (HTTP ${status})${suffix}.`)
}

/** Generates speech for `text` with one API call. Never returns or logs the API key. */
export async function generateSpeech(
  { apiKey, model, voice, text }: SpeechRequest,
  fetcher: Fetcher = fetch
): Promise<SpeechResult> {
  const body = {
    model,
    input: [{ type: 'user_input', content: [{ type: 'text', text }] }],
    response_format: { type: 'audio', mime_type: REQUESTED_MIME_TYPE, sample_rate: TTS_SAMPLE_RATE },
    generation_config: { speech_config: [{ voice }] },
  }

  let response: Response
  try {
    response = await fetcher(GEMINI_INTERACTIONS_URL, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (failure) {
    if (failure instanceof Error && (failure.name === 'TimeoutError' || failure.name === 'AbortError')) {
      throw new HttpError(504, 'TTS_TIMEOUT', 'Gemini text-to-speech took too long to respond. Please try again.')
    }
    throw new HttpError(502, 'TTS_UNREACHABLE', 'Could not reach Gemini text-to-speech. Please try again.')
  }

  let json: unknown = null
  try {
    json = await response.json()
  } catch {
    json = null
  }

  if (!response.ok) {
    const error = typeof json === 'object' && json !== null ? (json as Record<string, unknown>).error : null
    const message = typeof error === 'object' && error !== null ? (error as Record<string, unknown>).message : null
    throw upstreamError(response.status, model, safeDetail(message, [apiKey]))
  }

  const audio = findAudioBlock(json)
  if (!audio) {
    throw new HttpError(502, 'TTS_EMPTY_AUDIO', 'Gemini returned no audio for this text.')
  }
  if (audio.data.length > MAX_AUDIO_BASE64_CHARS) {
    throw new HttpError(
      413,
      'TTS_AUDIO_TOO_LONG',
      'The spoken version of this reply is too long to send in one piece. The text answer is still shown.'
    )
  }
  return { audio: audio.data, mimeType: audio.mimeType }
}
