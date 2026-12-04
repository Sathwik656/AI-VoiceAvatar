/**
 * Validates Gemini's audio and turns it into the exact input LiveAvatar LITE
 * `repeatAudio()` expects: PCM 16-bit signed, 24,000 Hz, mono, little-endian,
 * Base64-encoded (once).
 *
 * This module is pure (no DOM, no network, no React) so it can be unit-tested with
 * synthetic data. It never resamples or re-encodes audio it cannot trust: anything
 * that is not already 24 kHz mono 16-bit PCM is rejected with a specific error.
 *
 * Facts it relies on (LiveAvatar Web SDK 0.0.20 and the LITE docs):
 *  - `repeatAudio()` does NOT Base64-encode its input. It slices the string it is
 *    given into chunks, so the string must already be valid Base64. Raw PCM or a
 *    WAV file passed to it produces invalid audio.
 *  - Gemini returns headerless `audio/l16` when asked for it, or a WAV file (RIFF
 *    header + PCM) as its unary default.
 */

export const AVATAR_SAMPLE_RATE = 24_000
export const AVATAR_CHANNELS = 1
export const AVATAR_BITS_PER_SAMPLE = 16
const BYTES_PER_SECOND = AVATAR_SAMPLE_RATE * AVATAR_CHANNELS * (AVATAR_BITS_PER_SAMPLE / 8)

export type AudioErrorCode =
  | 'EMPTY_AUDIO'
  | 'INVALID_BASE64'
  | 'UNSUPPORTED_AUDIO_FORMAT'
  | 'INVALID_WAV'
  | 'UNSUPPORTED_WAV_FORMAT'
  | 'INVALID_PCM_LENGTH'
  | 'AUDIO_TOO_LARGE'

/** An audio problem with a message that is safe and useful to show to the user. */
export class AudioProcessingError extends Error {
  readonly code: AudioErrorCode

  constructor(code: AudioErrorCode, message: string) {
    super(message)
    this.name = 'AudioProcessingError'
    this.code = code
  }
}

/**
 * Largest audio accepted for one segment. It matches what the speech endpoint is
 * allowed to return (about 62 seconds), so an oversized payload is refused here too
 * instead of being sent to the avatar or the browser.
 */
export const MAX_AVATAR_AUDIO_BYTES = 3_000_000

export interface AvatarAudio {
  /** Base64 of PCM 16-bit / 24 kHz / mono / little-endian. Ready for `repeatAudio()`. */
  base64: string
  /** The PCM bytes themselves (the browser fallback wraps them in a WAV header to play them). */
  pcm: Uint8Array
  /** Number of PCM bytes (always even). */
  byteLength: number
  durationMs: number
  /** Whether Gemini sent headerless PCM or a WAV container that had to be unwrapped. */
  source: 'pcm' | 'wav'
}

/* -------------------------------------------------------------------------- */
/* Base64                                                                     */
/* -------------------------------------------------------------------------- */

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const WHITESPACE_PATTERN = /\s/

const stripWhitespace = (value: string): string =>
  WHITESPACE_PATTERN.test(value) ? value.replace(/\s+/g, '') : value

function decodeCompactBase64(compact: string): Uint8Array {
  if (compact.length === 0) {
    throw new AudioProcessingError('EMPTY_AUDIO', 'The speech service returned empty audio.')
  }
  if (compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    throw new AudioProcessingError('INVALID_BASE64', 'The speech audio was not valid Base64 data.')
  }
  let binary: string
  try {
    binary = atob(compact)
  } catch {
    throw new AudioProcessingError('INVALID_BASE64', 'The speech audio was not valid Base64 data.')
  }
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Strict Base64 -> bytes. The input must be standard, padded Base64. */
export function decodeBase64(value: string): Uint8Array {
  return decodeCompactBase64(stripWhitespace(value))
}

/** Bytes -> standard padded Base64. */
export function encodeBase64(bytes: Uint8Array): string {
  const block = 0x4000
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += block) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(offset, offset + block) as unknown as number[]))
  }
  return btoa(chunks.join(''))
}

/* -------------------------------------------------------------------------- */
/* MIME type                                                                  */
/* -------------------------------------------------------------------------- */

type MimeKind = 'pcm' | 'wav' | 'unknown' | 'unsupported'

const WAV_TYPES = new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'])
const PCM_TYPES = new Set(['audio/l16', 'audio/pcm'])

interface ParsedMime {
  kind: MimeKind
  base: string
  rate: number | null
  channels: number | null
}

function parseMime(mimeType: string | null | undefined): ParsedMime {
  const raw = (mimeType ?? '').trim().toLowerCase()
  if (!raw) return { kind: 'unknown', base: '', rate: null, channels: null }

  const [base, ...params] = raw.split(';').map((part) => part.trim())
  let rate: number | null = null
  let channels: number | null = null
  for (const param of params) {
    const [name, value] = param.split('=').map((part) => part.trim())
    if (name === 'rate' && value) rate = Number(value)
    if (name === 'channels' && value) channels = Number(value)
  }
  const kind: MimeKind = WAV_TYPES.has(base) ? 'wav' : PCM_TYPES.has(base) ? 'pcm' : 'unsupported'
  return { kind, base, rate, channels }
}

/* -------------------------------------------------------------------------- */
/* WAV                                                                        */
/* -------------------------------------------------------------------------- */

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length))

export function hasWavHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE'
}

export interface ParsedWav {
  pcm: Uint8Array
  sampleRate: number
  channels: number
  bitsPerSample: number
}

const WAVE_FORMAT_PCM = 1
const WAVE_FORMAT_EXTENSIBLE = 0xfffe
const UNKNOWN_DATA_SIZES = new Set([0, 0xffffffff])

/**
 * Reads a RIFF/WAVE file chunk by chunk (never by skipping a fixed number of
 * bytes), and returns its PCM samples and format. Extra chunks such as LIST or
 * fact before the data are skipped, and odd-sized chunks are handled (RIFF pads
 * them to an even length).
 */
export function parseWav(bytes: Uint8Array): ParsedWav {
  if (!hasWavHeader(bytes)) {
    throw new AudioProcessingError('INVALID_WAV', 'The speech audio is not a valid WAV file (no RIFF/WAVE header).')
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let format: { sampleRate: number; channels: number; bitsPerSample: number } | null = null
  let offset = 12

  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, 4)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8

    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) {
        throw new AudioProcessingError('INVALID_WAV', 'The WAV file has a damaged format chunk.')
      }
      let tag = view.getUint16(body, true)
      if (tag === WAVE_FORMAT_EXTENSIBLE) {
        // The real format tag is the first two bytes of the sub-format GUID.
        if (size < 40 || body + 26 > bytes.length) {
          throw new AudioProcessingError('INVALID_WAV', 'The WAV file has a damaged format chunk.')
        }
        tag = view.getUint16(body + 24, true)
      }
      if (tag !== WAVE_FORMAT_PCM) {
        throw new AudioProcessingError('UNSUPPORTED_WAV_FORMAT', 'The WAV audio is not uncompressed PCM, which the avatar needs.')
      }
      format = {
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      }
    } else if (id === 'data') {
      if (!format) {
        throw new AudioProcessingError('INVALID_WAV', 'The WAV file has audio data before its format chunk.')
      }
      const remaining = bytes.length - body
      // Streaming encoders leave the size as 0 or 0xFFFFFFFF: the data runs to the end.
      const length = UNKNOWN_DATA_SIZES.has(size) ? remaining : size
      if (length > remaining) {
        throw new AudioProcessingError('INVALID_WAV', 'The WAV audio data is truncated.')
      }
      return { pcm: bytes.subarray(body, body + length), ...format }
    }

    // RIFF chunks are padded to an even size.
    offset = body + size + (size % 2)
  }

  throw new AudioProcessingError('INVALID_WAV', 'The WAV file has no audio data chunk.')
}

/* -------------------------------------------------------------------------- */
/* Putting it together                                                        */
/* -------------------------------------------------------------------------- */

/** Containers that are certainly not PCM (checked by their first bytes). */
function foreignFormat(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && ascii(bytes, 0, 3) === 'ID3') return 'MP3'
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === 'OggS') return 'Ogg'
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === 'fLaC') return 'FLAC'
  if (bytes.length >= 8 && ascii(bytes, 4, 4) === 'ftyp') return 'MP4/AAC'
  return null
}

function assertAvatarFormat(sampleRate: number, channels: number, bitsPerSample: number, origin: string): void {
  if (sampleRate !== AVATAR_SAMPLE_RATE || channels !== AVATAR_CHANNELS || bitsPerSample !== AVATAR_BITS_PER_SAMPLE) {
    throw new AudioProcessingError(
      'UNSUPPORTED_WAV_FORMAT',
      `The ${origin} audio is ${sampleRate} Hz, ${channels} channel(s), ${bitsPerSample}-bit. ` +
        `The avatar needs ${AVATAR_SAMPLE_RATE} Hz, mono, 16-bit.`
    )
  }
}

/**
 * Validates Gemini's audio and returns Base64 PCM for `repeatAudio()`.
 *
 * `base64` is what the speech endpoint returned and `mimeType` the type Gemini
 * reported (may be null). The bytes are the source of truth: a RIFF header means
 * WAV whatever the MIME type says. Headerless PCM is validated and its original
 * Base64 string is reused as-is (no decode/encode round trip); WAV is unwrapped
 * and its PCM encoded exactly once.
 */
export function prepareAvatarAudio(
  base64: string,
  mimeType: string | null = null,
  { maxBytes = MAX_AVATAR_AUDIO_BYTES }: { maxBytes?: number } = {}
): AvatarAudio {
  const mime = parseMime(mimeType)
  if (mime.kind === 'unsupported') {
    throw new AudioProcessingError(
      'UNSUPPORTED_AUDIO_FORMAT',
      `The speech service returned "${mime.base}" audio, which the avatar cannot play (it needs 24 kHz 16-bit PCM).`
    )
  }

  const compact = stripWhitespace(base64)
  const bytes = decodeCompactBase64(compact)

  let pcm: Uint8Array
  let reusableBase64: string | null = null
  let source: AvatarAudio['source']

  if (hasWavHeader(bytes)) {
    const wav = parseWav(bytes)
    assertAvatarFormat(wav.sampleRate, wav.channels, wav.bitsPerSample, 'WAV')
    pcm = wav.pcm
    source = 'wav'
  } else {
    const foreign = foreignFormat(bytes)
    if (foreign) {
      throw new AudioProcessingError(
        'UNSUPPORTED_AUDIO_FORMAT',
        `The speech service returned ${foreign} audio, which the avatar cannot play (it needs 24 kHz 16-bit PCM).`
      )
    }
    if (mime.kind === 'wav') {
      throw new AudioProcessingError('INVALID_WAV', 'The speech audio was reported as WAV but has no RIFF/WAVE header.')
    }
    if (mime.rate !== null && mime.rate !== AVATAR_SAMPLE_RATE) {
      throw new AudioProcessingError(
        'UNSUPPORTED_AUDIO_FORMAT',
        `The speech audio is ${mime.rate} Hz. The avatar needs ${AVATAR_SAMPLE_RATE} Hz.`
      )
    }
    if (mime.channels !== null && mime.channels !== AVATAR_CHANNELS) {
      throw new AudioProcessingError(
        'UNSUPPORTED_AUDIO_FORMAT',
        `The speech audio has ${mime.channels} channels. The avatar needs mono.`
      )
    }
    pcm = bytes
    reusableBase64 = compact
    source = 'pcm'
  }

  if (pcm.length === 0) {
    throw new AudioProcessingError('EMPTY_AUDIO', 'The speech service returned audio with no samples.')
  }
  // 16-bit samples are two bytes each: an odd length means a cut-off sample.
  if (pcm.length % 2 !== 0) {
    throw new AudioProcessingError('INVALID_PCM_LENGTH', 'The speech audio has an incomplete sample (odd number of bytes).')
  }

  if (pcm.length > maxBytes) {
    throw new AudioProcessingError(
      'AUDIO_TOO_LARGE',
      `The speech audio is too large (${(pcm.length / BYTES_PER_SECOND).toFixed(0)} s; the limit is ${(maxBytes / BYTES_PER_SECOND).toFixed(0)} s).`
    )
  }

  return {
    base64: reusableBase64 ?? encodeBase64(pcm),
    pcm,
    byteLength: pcm.length,
    durationMs: Math.round((pcm.length / BYTES_PER_SECOND) * 1000),
    source,
  }
}

/**
 * Wraps PCM 16-bit / 24 kHz / mono samples in a 44-byte WAV header so a browser
 * <audio> element can play them. Used only by the browser fallback; the avatar
 * always gets the headerless PCM.
 */
export function pcmToWav(pcm: Uint8Array): Uint8Array {
  const wav = new Uint8Array(44 + pcm.length)
  const view = new DataView(wav.buffer)
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) wav[offset + index] = value.charCodeAt(index)
  }
  text(0, 'RIFF')
  view.setUint32(4, 36 + pcm.length, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, WAVE_FORMAT_PCM, true)
  view.setUint16(22, AVATAR_CHANNELS, true)
  view.setUint32(24, AVATAR_SAMPLE_RATE, true)
  view.setUint32(28, BYTES_PER_SECOND, true)
  view.setUint16(32, AVATAR_CHANNELS * (AVATAR_BITS_PER_SAMPLE / 8), true)
  view.setUint16(34, AVATAR_BITS_PER_SAMPLE, true)
  text(36, 'data')
  view.setUint32(40, pcm.length, true)
  wav.set(pcm, 44)
  return wav
}
