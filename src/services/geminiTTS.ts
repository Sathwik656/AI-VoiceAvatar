import { prepareAvatarAudio, type AvatarAudio } from '../utils/audioProcessor'
import { markVoicePerf } from '../utils/voicePerf'

/**
 * Browser side of Gemini text-to-speech.
 *
 *   reply text -> POST /api/gemini-tts (our Vercel function holds the Gemini key)
 *              -> Base64 audio + the MIME type Gemini reported
 *              -> audioProcessor: validated PCM 16-bit / 24 kHz / mono, Base64
 *              -> ready for LiveAvatar `repeatAudio()`
 *
 * The Gemini API key never reaches this code. One call produces the complete
 * audio for one message.
 */

export const SPEECH_ENDPOINT = '/api/gemini-tts'

export type SpeechGenerationErrorCode =
  | 'EMPTY_TEXT'
  | 'NETWORK_ERROR'
  | 'INVALID_RESPONSE'
  | (string & {}) // codes returned by the speech endpoint (for example TTS_QUOTA_EXCEEDED)

/** A speech failure with a message that is safe and useful to show to the user. */
export class SpeechGenerationError extends Error {
  readonly code: SpeechGenerationErrorCode

  constructor(code: SpeechGenerationErrorCode, message: string) {
    super(message)
    this.name = 'SpeechGenerationError'
    this.code = code
  }
}

export const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'

/**
 * Removes Markdown symbols that a voice would read out loud (asterisks,
 * backticks, heading marks, bullet dashes). The words themselves are unchanged.
 */
export function prepareSpeechText(text: string): string {
  return text
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[*`]+/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

export interface SynthesizeOptions {
  signal?: AbortSignal
  /** Replaces `fetch` (used by tests). */
  fetcher?: typeof fetch
  /** True when `text` was already cleaned by `prepareSpeechText`. */
  prepared?: boolean
  /** Optional correlation ID for dev-only `performance.now()` tracing. */
  perfId?: string
}

/** Generates validated avatar audio for `text`. Rejects with AbortError when `signal` aborts. */
export async function synthesizeSpeech(
  text: string,
  { signal, fetcher = fetch, prepared = false, perfId }: SynthesizeOptions = {}
): Promise<AvatarAudio> {
  const speechText = prepared ? text.trim() : prepareSpeechText(text)
  if (!speechText) {
    throw new SpeechGenerationError('EMPTY_TEXT', 'There is no text to speak.')
  }

  markVoicePerf(perfId, 'ttsRequestStarted')

  let response: Response
  try {
    response = await fetcher(SPEECH_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: speechText }),
      signal,
    })
  } catch (failure) {
    if (isAbortError(failure) || signal?.aborted) throw failure
    throw new SpeechGenerationError('NETWORK_ERROR', 'Could not reach the speech service. Check your connection and try again.')
  }

  let json: unknown = null
  try {
    json = await response.json()
  } catch (failure) {
    if (isAbortError(failure) || signal?.aborted) throw failure
    json = null
  }
  markVoicePerf(perfId, 'ttsResponseReceived')
  const record = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : null

  if (!response.ok) {
    const error = record?.error
    const errorRecord = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null
    const message =
      typeof errorRecord?.message === 'string' ? errorRecord.message : `The speech service is unavailable (HTTP ${response.status}).`
    const code = typeof errorRecord?.code === 'string' ? errorRecord.code : 'TTS_REQUEST_FAILED'
    throw new SpeechGenerationError(code, message)
  }

  if (!record || typeof record.audio !== 'string') {
    throw new SpeechGenerationError('INVALID_RESPONSE', 'The speech service returned an unexpected response.')
  }
  const mimeType = typeof record.mimeType === 'string' ? record.mimeType : null

  // Throws AudioProcessingError (with a user-safe message) for empty, malformed or unsupported audio.
  const audio = prepareAvatarAudio(record.audio, mimeType)
  markVoicePerf(perfId, 'audioProcessingCompleted')
  console.info(
    `[tts] audio ready: ${audio.source === 'wav' ? 'WAV unwrapped to PCM' : 'PCM'}, ${audio.byteLength} bytes, ${(audio.durationMs / 1000).toFixed(1)} s` +
      (mimeType ? ` (reported ${mimeType})` : '')
  )
  return audio
}
