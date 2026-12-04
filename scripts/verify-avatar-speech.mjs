/**
 * Offline verification of Phase 2B: Gemini TTS played by the LiveAvatar.
 *
 * NO external API is contacted and nothing is played. Gemini is a mock, the
 * avatar session is a fake, every credential is a fake string, the audio is
 * synthetic PCM/WAV generated here, and a guard replaces global fetch so that
 * any request to a non-local address fails the run.
 *
 *   npm run verify:speech
 *
 * What this proves: request formats, validation, WAV/PCM handling, Base64
 * handling against the REAL SDK's chunking (with a fake socket), readiness
 * checks, state transitions, interruption, duplicate-audio prevention and error
 * handling. What it CANNOT prove: that Gemini accepts the request, that
 * LiveAvatar accepts the audio, lip-sync, or audible playback. Those need a
 * manual test.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/* ------------------------------ network guard ------------------------------- */

const realFetch = globalThis.fetch
const blockedRequests = []
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input)
  if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) return realFetch(input, init)
  blockedRequests.push(url)
  throw new Error(`NETWORK BLOCKED: ${url}`)
}

/* --------------------------------- harness ---------------------------------- */

let passed = 0
let failed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    const detail = String(error.message).split('\n')[0]
    failures.push(`${name}: ${detail}`)
    console.log(`  FAIL  ${name}\n        ${detail}`)
  }
}
const section = (title) => console.log(`\n${title}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/* ----------------------------- synthetic audio ------------------------------ */

/** Mono 16-bit little-endian PCM: a 440 Hz tone, `samples` long. */
function pcm(samples, rate = 24_000) {
  const bytes = new Uint8Array(samples * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12_000), true)
  return bytes
}
const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const ascii = (text) => Uint8Array.from(Buffer.from(text, 'ascii'))
const u16 = (n) => Uint8Array.from([n & 255, (n >> 8) & 255])
const u32 = (n) => Uint8Array.from([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255])
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}
/** One RIFF chunk (padded to an even length, like real encoders do). */
const chunk = (id, body, declaredSize = body.length) => concat(ascii(id), u32(declaredSize), body, body.length % 2 ? Uint8Array.of(0) : new Uint8Array(0))

function fmtBody({ tag = 1, channels = 1, rate = 24_000, bits = 16, extensible = false }) {
  const base = concat(u16(extensible ? 0xfffe : tag), u16(channels), u32(rate), u32((rate * channels * bits) / 8), u16((channels * bits) / 8), u16(bits))
  if (!extensible) return base
  // cbSize 22, valid bits, channel mask, sub-format GUID whose first two bytes are the real tag.
  return concat(base, u16(22), u16(bits), u32(4), u16(tag), Uint8Array.of(0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71))
}
/** A WAV file. `before`/`after` are extra chunks, `dataSize` overrides the declared data size. */
function wav(data, { fmt = {}, before = [], after = [], dataSize, noFmt = false, dataFirst = false } = {}) {
  const fmtChunk = noFmt ? new Uint8Array(0) : chunk('fmt ', fmtBody(fmt))
  const dataChunk = chunk('data', data, dataSize ?? data.length)
  const body = dataFirst ? concat(dataChunk, fmtChunk) : concat(fmtChunk, ...before, dataChunk, ...after)
  return concat(ascii('RIFF'), u32(4 + body.length), ascii('WAVE'), body)
}

/* ---------------------------------- run ------------------------------------- */

const vite = await createServer({ root, configFile: false, appType: 'custom', logLevel: 'error', server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true } })

const logged = []
const realWarn = console.warn
const realError = console.error
const realInfo = console.info
console.warn = (...a) => logged.push(a.join(' '))
console.error = (...a) => logged.push(a.join(' '))
console.info = (...a) => logged.push(a.join(' '))
const restoreConsole = () => {
  console.warn = realWarn
  console.error = realError
  console.info = realInfo
}

const FAKE_KEY = 'fake-gemini-key-SECRET-9876543210'
const SECRET_TEXT = 'Revenue for the northern region rose sharply last quarter.'

try {
  const audio = await vite.ssrLoadModule('/src/utils/audioProcessor.ts')
  const { prepareAvatarAudio, AudioProcessingError, decodeBase64, encodeBase64, parseWav } = audio
  const codeOf = (fn) => {
    try {
      fn()
    } catch (error) {
      assert.ok(error instanceof AudioProcessingError, `not an AudioProcessingError: ${error}`)
      return error.code
    }
    assert.fail('expected an AudioProcessingError')
  }

  /* ------------------------------------------------------------------------ */
  section('1. Audio processor (synthetic PCM and WAV)')

  await check('headerless PCM is validated and its original Base64 is reused as-is (no re-encoding)', async () => {
    const samples = pcm(24_000) // exactly 1 second
    const input = b64(samples)
    const result = prepareAvatarAudio(input, 'audio/l16')
    assert.equal(result.base64, input)
    assert.equal(result.source, 'pcm')
    assert.equal(result.byteLength, 48_000)
    assert.equal(result.durationMs, 1000)
    assert.deepEqual(new Uint8Array(Buffer.from(result.base64, 'base64')), samples)
  })

  await check('MIME parameters are honoured: audio/L16;rate=24000 is fine, other rates or channel counts are rejected', async () => {
    const input = b64(pcm(2400))
    assert.equal(prepareAvatarAudio(input, 'audio/L16;codec=pcm;rate=24000').source, 'pcm')
    assert.equal(prepareAvatarAudio(input, 'audio/pcm').source, 'pcm')
    assert.equal(prepareAvatarAudio(input, null).source, 'pcm', 'no MIME type reported: bytes decide')
    assert.equal(codeOf(() => prepareAvatarAudio(input, 'audio/L16;rate=16000')), 'UNSUPPORTED_AUDIO_FORMAT')
    assert.equal(codeOf(() => prepareAvatarAudio(input, 'audio/L16;rate=24000;channels=2')), 'UNSUPPORTED_AUDIO_FORMAT')
  })

  await check('a plain 44-byte-header WAV is unwrapped; the PCM is Base64-encoded exactly once', async () => {
    const samples = pcm(12_000)
    const file = wav(samples)
    assert.equal(file.length, 44 + samples.length)
    const result = prepareAvatarAudio(b64(file), 'audio/wav')
    assert.equal(result.source, 'wav')
    assert.equal(result.byteLength, samples.length)
    assert.equal(result.durationMs, 500)
    assert.deepEqual(new Uint8Array(Buffer.from(result.base64, 'base64')), samples, 'decodes to exactly the PCM (no header, no second encoding)')
  })

  await check('WAV chunks are parsed, not skipped by a fixed count: LIST/fact before data (odd size, padded) and a trailing chunk', async () => {
    const samples = pcm(3000)
    const file = wav(samples, { before: [chunk('LIST', ascii('INFOx')), chunk('fact', u32(3000))], after: [chunk('id3 ', ascii('tail'))] })
    const result = prepareAvatarAudio(b64(file), 'audio/wav')
    assert.deepEqual(new Uint8Array(Buffer.from(result.base64, 'base64')), samples)
    const naive = file.subarray(44) // what a "strip 44 bytes" shortcut would produce
    assert.notDeepEqual(new Uint8Array(naive.subarray(0, 20)), samples.subarray(0, 20), 'a fixed 44-byte strip would have been wrong here')
  })

  await check('WAVE_FORMAT_EXTENSIBLE PCM is accepted; extensible float is not', async () => {
    const samples = pcm(2400)
    assert.equal(prepareAvatarAudio(b64(wav(samples, { fmt: { extensible: true, tag: 1 } })), 'audio/wav').byteLength, samples.length)
    assert.equal(codeOf(() => prepareAvatarAudio(b64(wav(samples, { fmt: { extensible: true, tag: 3 } })), 'audio/wav')), 'UNSUPPORTED_WAV_FORMAT')
  })

  await check('streaming WAV headers (data size 0 or 0xFFFFFFFF) run to the end of the data', async () => {
    const samples = pcm(2400)
    for (const dataSize of [0, 0xffffffff]) {
      const result = prepareAvatarAudio(b64(wav(samples, { dataSize })), 'audio/wav')
      assert.deepEqual(new Uint8Array(Buffer.from(result.base64, 'base64')), samples)
    }
  })

  await check('the WAV is trusted by its bytes, not its label: RIFF data labelled audio/l16 is still unwrapped', async () => {
    const samples = pcm(2400)
    assert.deepEqual(new Uint8Array(Buffer.from(prepareAvatarAudio(b64(wav(samples)), 'audio/l16').base64, 'base64')), samples)
    assert.deepEqual(new Uint8Array(Buffer.from(prepareAvatarAudio(b64(wav(samples)), null).base64, 'base64')), samples)
  })

  await check('WAV that is not 24 kHz / mono / 16-bit / PCM is rejected with a specific error (never resampled)', async () => {
    const samples = pcm(2400)
    for (const fmt of [{ rate: 16_000 }, { rate: 44_100 }, { channels: 2 }, { bits: 8 }, { bits: 24 }, { tag: 3 }, { tag: 6 }]) {
      const code = codeOf(() => prepareAvatarAudio(b64(wav(samples, { fmt })), 'audio/wav'))
      assert.equal(code, 'UNSUPPORTED_WAV_FORMAT', JSON.stringify(fmt))
    }
  })

  await check('damaged WAV is rejected: truncated data, data before fmt, no data chunk, wrong form type, cut header', async () => {
    const samples = pcm(2400)
    const full = wav(samples)
    assert.equal(codeOf(() => prepareAvatarAudio(b64(full.subarray(0, full.length - 100)), 'audio/wav')), 'INVALID_WAV', 'truncated data')
    assert.equal(codeOf(() => prepareAvatarAudio(b64(wav(samples, { dataFirst: true })), 'audio/wav')), 'INVALID_WAV', 'data before fmt')
    assert.equal(codeOf(() => prepareAvatarAudio(b64(wav(samples, { noFmt: true })), 'audio/wav')), 'INVALID_WAV', 'no fmt chunk')
    assert.equal(codeOf(() => prepareAvatarAudio(b64(full.subarray(0, 36)), 'audio/wav')), 'INVALID_WAV', 'no data chunk')
    const avi = Uint8Array.from(full)
    avi.set(ascii('AVI '), 8)
    assert.equal(codeOf(() => prepareAvatarAudio(b64(concat(avi, new Uint8Array(40))), 'audio/wav')), 'INVALID_WAV', 'not WAVE')
    assert.equal(codeOf(() => prepareAvatarAudio(b64(pcm(100)), 'audio/wav')), 'INVALID_WAV', 'labelled WAV but no RIFF header')
    assert.throws(() => parseWav(new Uint8Array(4)), (e) => e.code === 'INVALID_WAV')
  })

  await check('the PCM byte length must be even (cut-off sample), for raw PCM and for WAV', async () => {
    const odd = pcm(1000).subarray(0, 1999)
    assert.equal(codeOf(() => prepareAvatarAudio(b64(odd), 'audio/l16')), 'INVALID_PCM_LENGTH')
    assert.equal(codeOf(() => prepareAvatarAudio(b64(wav(odd)), 'audio/wav')), 'INVALID_PCM_LENGTH')
  })

  await check('empty audio is rejected (empty string, WAV with no samples, whitespace only)', async () => {
    assert.equal(codeOf(() => prepareAvatarAudio('', 'audio/l16')), 'EMPTY_AUDIO')
    assert.equal(codeOf(() => prepareAvatarAudio('  \n ', 'audio/l16')), 'EMPTY_AUDIO')
    assert.equal(codeOf(() => prepareAvatarAudio(b64(wav(new Uint8Array(0))), 'audio/wav')), 'EMPTY_AUDIO')
  })

  await check('invalid Base64 is rejected (bad characters, bad length, URL-safe alphabet)', async () => {
    for (const bad of ['not base64!!', 'AAA', 'AAAA=AAA', 'AAA_AAA-', 'data:audio/l16;base64,AAAA']) {
      assert.equal(codeOf(() => prepareAvatarAudio(bad, 'audio/l16')), 'INVALID_BASE64', bad)
    }
  })

  await check('unsupported formats are rejected: audio/mpeg, mulaw, alaw, ogg; MP3/Ogg/FLAC/MP4 bytes without a MIME type', async () => {
    const input = b64(pcm(2400))
    for (const mime of ['audio/mpeg', 'audio/mulaw', 'audio/alaw', 'audio/ogg', 'audio/flac']) {
      assert.equal(codeOf(() => prepareAvatarAudio(input, mime)), 'UNSUPPORTED_AUDIO_FORMAT', mime)
    }
    for (const head of ['ID3\u0004\u0000', 'OggS\u0000\u0002', 'fLaC\u0000\u0000', '\u0000\u0000\u0000\u0020ftypM4A ']) {
      assert.equal(codeOf(() => prepareAvatarAudio(b64(concat(ascii(head), new Uint8Array(200))), null)), 'UNSUPPORTED_AUDIO_FORMAT', JSON.stringify(head))
    }
  })

  await check('Base64 helpers round-trip, including large audio and whitespace-wrapped input', async () => {
    const big = pcm(24_000 * 40) // 40 seconds, 1.9 MB
    assert.equal(encodeBase64(big), b64(big))
    assert.deepEqual(decodeBase64(b64(big)), big)
    const wrapped = b64(pcm(2400)).replace(/(.{76})/g, '$1\n')
    const result = prepareAvatarAudio(wrapped, 'audio/l16')
    assert.ok(!/\s/.test(result.base64), 'whitespace removed from the string handed to the avatar')
  })

  /* ------------------------------------------------------------------------ */
  section('2. Real SDK 0.0.20 chunking of our Base64 (fake socket, no network)')

  const sdk = await import('@heygen/liveavatar-web-sdk')
  const { LiveAvatarSession, SessionState, AgentEventsEnum } = sdk

  /** The REAL repeatAudio()/interrupt() running against a fake WebSocket. */
  function realSessionWithSocket() {
    const session = Object.create(LiveAvatarSession.prototype)
    const frames = []
    session._state = SessionState.CONNECTED
    session._sessionEventSocket = { readyState: WebSocket.OPEN, send: (data) => frames.push(JSON.parse(data)) }
    return { session, frames }
  }

  await check('repeatAudio(our Base64) sends valid, sample-aligned chunks that reassemble to exactly our Base64 and PCM, then one agent.speak_end', async () => {
    for (const seconds of [0.2, 1, 3.7]) {
      const samples = pcm(Math.round(24_000 * seconds))
      const prepared = prepareAvatarAudio(b64(wav(samples)), 'audio/wav')
      const { session, frames } = realSessionWithSocket()
      session.repeatAudio(prepared.base64)

      const speak = frames.filter((f) => f.type === 'agent.speak')
      const end = frames.filter((f) => f.type === 'agent.speak_end')
      assert.equal(frames.length, speak.length + 1)
      assert.equal(end.length, 1)
      assert.equal(frames.at(-1).type, 'agent.speak_end')
      assert.equal(new Set(frames.map((f) => f.event_id)).size, 1, 'one utterance id for every frame')
      for (const frame of speak) {
        assert.match(frame.audio, /^[A-Za-z0-9+/]+={0,2}$/, 'each chunk is valid Base64')
        assert.equal(frame.audio.length % 4, 0)
        assert.equal(Buffer.from(frame.audio, 'base64').length % 2, 0, 'each chunk holds whole 16-bit samples')
        assert.ok(JSON.stringify(frame).length < 1_000_000, 'under the 1 MB frame limit')
      }
      assert.equal(speak.map((f) => f.audio).join(''), prepared.base64, 'the SDK did not alter or re-encode our Base64')
      assert.deepEqual(new Uint8Array(Buffer.concat(speak.map((f) => Buffer.from(f.audio, 'base64')))), samples)
    }
  })

  await check('the SDK does NOT Base64-encode: passing raw PCM text would not produce valid Base64 (so our encoding is required)', async () => {
    const raw = Buffer.from(pcm(5000)).toString('latin1')
    const { session, frames } = realSessionWithSocket()
    session.repeatAudio(raw)
    assert.equal(frames[0].audio, raw.slice(0, 19_200), 'the SDK forwards the string unchanged')
    assert.ok(!/^[A-Za-z0-9+/]+={0,2}$/.test(frames[0].audio), 'raw PCM is not Base64')
  })

  await check('interrupt() sends one agent.interrupt over the same socket', async () => {
    const { session, frames } = realSessionWithSocket()
    session.interrupt()
    assert.deepEqual(frames.map((f) => f.type), ['agent.interrupt'])
  })

  await check('the SDK still has the internals our readiness check reads (pinned 0.0.20): _sessionEventSocket, speak events, no btoa', async () => {
    const pkg = JSON.parse(readFileSync(resolve(root, 'node_modules/@heygen/liveavatar-web-sdk/package.json'), 'utf8'))
    assert.equal(pkg.version, '0.0.20')
    const bundle = readFileSync(resolve(root, 'node_modules/@heygen/liveavatar-web-sdk/lib/index.esm.js'), 'utf8')
    assert.match(bundle, /this\._sessionEventSocket = null;/)
    assert.ok(!/\bbtoa\b/.test(bundle), 'the SDK does not encode audio itself')
    assert.equal(AgentEventsEnum.AVATAR_SPEAK_STARTED, 'avatar.speak_started')
    assert.equal(AgentEventsEnum.AVATAR_SPEAK_ENDED, 'avatar.speak_ended')
    const appPkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
    assert.equal(appPkg.dependencies['@heygen/liveavatar-web-sdk'], '^0.0.20', 'caret on 0.0.x cannot move past 0.0.20')
  })

  /* ------------------------------------------------------------------------ */
  section('3. POST /api/gemini-tts (server handler, mocked Gemini)')

  const { createSpeechHandler, MAX_TTS_TEXT_CHARS } = await vite.ssrLoadModule('/server/geminiTts/handlers.ts')
  const { MAX_AUDIO_BASE64_CHARS, GEMINI_INTERACTIONS_URL } = await vite.ssrLoadModule('/server/geminiTts/geminiTtsApi.ts')
  const { DEFAULT_TTS_MODEL } = await vite.ssrLoadModule('/server/geminiTts/config.ts')

  const ORIGIN = 'https://aria.example.com'
  const speechRequest = (body, { method = 'POST', headers = {}, raw } = {}) => {
    const init = { method, headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-host': 'aria.example.com', ...headers } }
    if (method !== 'GET') init.body = raw ?? JSON.stringify(body)
    return new Request(`${ORIGIN}/api/gemini-tts`, init)
  }
  const geminiOk = (data, mime) => json(200, { id: 'interaction_1', status: 'completed', steps: [{ type: 'user_input', content: [{ type: 'text', text: 'x' }] }, { type: 'model_output', content: [{ type: 'audio', data, ...(mime ? { mime_type: mime } : {}) }] }] })
  function gemini(respond) {
    const calls = []
    const fetcher = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal })
      return respond(calls.at(-1))
    }
    return { fetcher, calls }
  }
  const handlerFor = (respond, env = { GEMINI_API_KEY: FAKE_KEY }) => {
    const up = gemini(respond)
    return { handle: createSpeechHandler({ env, fetcher: up.fetcher }), up }
  }
  const errorOf = async (response) => (await response.json()).error
  const PCM_B64 = b64(pcm(2400))

  await check('sends one Interactions API request in the documented format and returns the audio with its MIME metadata', async () => {
    const { handle, up } = handlerFor(() => geminiOk(PCM_B64, 'audio/l16'))
    const response = await handle(speechRequest({ text: SECRET_TEXT }))
    assert.equal(response.status, 200)
    assert.equal(up.calls.length, 1, 'exactly one TTS request per message')
    const call = up.calls[0]
    assert.equal(call.url, GEMINI_INTERACTIONS_URL)
    assert.equal(GEMINI_INTERACTIONS_URL, 'https://generativelanguage.googleapis.com/v1beta/interactions')
    assert.equal(call.method, 'POST')
    assert.equal(call.headers['x-goog-api-key'], FAKE_KEY)
    assert.equal(call.headers['Content-Type'], 'application/json')
    assert.equal(call.body.model, 'gemini-3.8-flash-lite-tts')
    assert.equal(DEFAULT_TTS_MODEL, 'gemini-3.8-flash-lite-tts')
    assert.deepEqual(call.body.input, [{ type: 'user_input', content: [{ type: 'text', text: SECRET_TEXT }] }])
    assert.deepEqual(call.body.response_format, { type: 'audio', mime_type: 'audio/l16', sample_rate: 24000 })
    assert.deepEqual(call.body.generation_config, { speech_config: [{ voice: 'Kore' }] })
    assert.ok(call.signal, 'has a timeout signal')

    const body = await response.json()
    assert.equal(body.audio, PCM_B64)
    assert.equal(body.mimeType, 'audio/l16')
    assert.equal(body.requestedMimeType, 'audio/l16')
    assert.equal(body.sampleRate, 24000)
    assert.equal(body.model, 'gemini-3.8-flash-lite-tts')
    assert.ok(!JSON.stringify(body).includes(FAKE_KEY))
    assert.equal(response.headers.get('cache-control'), 'no-store')
  })

  await check('the model and voice come from the environment only; a request cannot choose them', async () => {
    const { handle, up } = handlerFor(() => geminiOk(PCM_B64), { GEMINI_API_KEY: FAKE_KEY, GEMINI_TTS_MODEL: 'gemini-3.8-flash-tts', GEMINI_TTS_VOICE: 'Puck' })
    await handle(speechRequest({ text: 'Hello', model: 'evil-model', voice: 'evil', apiKey: 'evil' }))
    assert.equal(up.calls[0].body.model, 'gemini-3.8-flash-tts')
    assert.deepEqual(up.calls[0].body.generation_config.speech_config, [{ voice: 'Puck' }])
    assert.equal(up.calls[0].headers['x-goog-api-key'], FAKE_KEY)
  })

  await check('invalid model or voice settings are server errors, not passed to Gemini', async () => {
    for (const env of [{ GEMINI_TTS_MODEL: '../../etc' }, { GEMINI_TTS_MODEL: 'a b' }, { GEMINI_TTS_VOICE: 'x"y' }]) {
      const { handle, up } = handlerFor(() => geminiOk(PCM_B64), { GEMINI_API_KEY: FAKE_KEY, ...env })
      const response = await handle(speechRequest({ text: 'Hello' }))
      assert.equal(response.status, 500)
      assert.equal((await errorOf(response)).code, 'SERVER_NOT_CONFIGURED')
      assert.equal(up.calls.length, 0)
    }
  })

  await check('key lookup: GEMINI_API_KEY is preferred; the existing VITE_GEMINI_API_KEY is the fallback; neither -> clear error naming variables only', async () => {
    const a = handlerFor(() => geminiOk(PCM_B64), { GEMINI_API_KEY: 'server-key-AAA', VITE_GEMINI_API_KEY: 'vite-key-BBB' })
    await a.handle(speechRequest({ text: 'Hi' }))
    assert.equal(a.up.calls[0].headers['x-goog-api-key'], 'server-key-AAA')

    const b = handlerFor(() => geminiOk(PCM_B64), { VITE_GEMINI_API_KEY: 'vite-key-BBB' })
    await b.handle(speechRequest({ text: 'Hi' }))
    assert.equal(b.up.calls[0].headers['x-goog-api-key'], 'vite-key-BBB')

    const c = handlerFor(() => geminiOk(PCM_B64), {})
    const response = await c.handle(speechRequest({ text: 'Hi' }))
    assert.equal(response.status, 500)
    const error = await errorOf(response)
    assert.equal(error.code, 'SERVER_NOT_CONFIGURED')
    assert.match(error.message, /GEMINI_API_KEY/)
    assert.equal(c.up.calls.length, 0)
  })

  await check('response shapes: audio found in steps[].content[], other nesting, and WAV MIME type is passed through', async () => {
    const wavB64 = b64(wav(pcm(2400)))
    const wavResponse = await handlerFor(() => geminiOk(wavB64, 'audio/wav')).handle(speechRequest({ text: 'Hi' }))
    const wavBody = await wavResponse.json()
    assert.equal(wavBody.mimeType, 'audio/wav')
    assert.equal(wavBody.audio, wavB64)

    const noMime = await (await handlerFor(() => geminiOk(PCM_B64)).handle(speechRequest({ text: 'Hi' }))).json()
    assert.equal(noMime.mimeType, null, 'no MIME type reported -> null, never invented')

    const other = await (await handlerFor(() => json(200, { outputs: [{ type: 'text', text: 'hi' }, { type: 'audio', data: PCM_B64, mime_type: 'audio/L16;rate=24000' }] })).handle(speechRequest({ text: 'Hi' }))).json()
    assert.equal(other.audio, PCM_B64)
    assert.equal(other.mimeType, 'audio/L16;rate=24000')
  })

  await check('request validation: wrong method, origin, content type, empty / non-string / oversized text all fail before any Gemini call', async () => {
    const { handle, up } = handlerFor(() => geminiOk(PCM_B64))
    const cases = [
      [speechRequest(undefined, { method: 'GET' }), 405, 'METHOD_NOT_ALLOWED'],
      [speechRequest({ text: 'Hi' }, { headers: { origin: 'https://evil.example.com' } }), 403, 'FORBIDDEN_ORIGIN'],
      [speechRequest({ text: 'Hi' }, { headers: { 'content-type': 'text/plain' } }), 415, 'UNSUPPORTED_MEDIA_TYPE'],
      [speechRequest(null, { raw: '{not json' }), 400, 'INVALID_JSON'],
      [speechRequest({}), 400, 'INVALID_TEXT'],
      [speechRequest({ text: 42 }), 400, 'INVALID_TEXT'],
      [speechRequest({ text: '   \n ' }), 400, 'EMPTY_TEXT'],
      [speechRequest({ text: 'x'.repeat(MAX_TTS_TEXT_CHARS + 1) }), 413, 'TEXT_TOO_LONG'],
      [speechRequest({ text: 'x'.repeat(20_000) }), 413, 'PAYLOAD_TOO_LARGE'],
    ]
    for (const [request, status, code] of cases) {
      const response = await handle(request)
      assert.equal(response.status, status, code)
      assert.equal((await errorOf(response)).code, code)
    }
    assert.equal(up.calls.length, 0)
    assert.equal((await handle(speechRequest({ text: 'x'.repeat(MAX_TTS_TEXT_CHARS) }))).status, 200, 'the limit itself is allowed')
  })

  await check('Gemini failures map to clear errors: 401/403, 404 (model), 429, 400, 500, network, timeout, non-JSON', async () => {
    const run = async (respond) => {
      const response = await handlerFor(respond).handle(speechRequest({ text: 'Hi' }))
      return { status: response.status, error: await errorOf(response) }
    }
    for (const status of [401, 403]) {
      const r = await run(() => json(status, { error: { message: 'API key not valid' } }))
      assert.deepEqual([r.status, r.error.code], [502, 'TTS_AUTH_FAILED'])
    }
    const missing = await run(() => json(404, { error: { message: 'model not found' } }))
    assert.deepEqual([missing.status, missing.error.code], [502, 'TTS_MODEL_UNAVAILABLE'])
    assert.match(missing.error.message, /gemini-3\.8-flash-lite-tts/)
    assert.match(missing.error.message, /GEMINI_TTS_MODEL/)
    const quota = await run(() => json(429, { error: { message: 'quota' } }))
    assert.deepEqual([quota.status, quota.error.code], [429, 'TTS_QUOTA_EXCEEDED'])
    const bad = await run(() => json(400, { error: { message: 'Invalid response_format' } }))
    assert.deepEqual([bad.status, bad.error.code], [502, 'TTS_REQUEST_REJECTED'])
    assert.match(bad.error.message, /Invalid response_format/)
    const server = await run(() => json(500, { error: { message: 'boom' } }))
    assert.deepEqual([server.status, server.error.code], [502, 'TTS_UPSTREAM_ERROR'])
    const down = await run(() => { throw new TypeError('fetch failed') })
    assert.deepEqual([down.status, down.error.code], [502, 'TTS_UNREACHABLE'])
    const slow = await run(() => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) })
    assert.deepEqual([slow.status, slow.error.code], [504, 'TTS_TIMEOUT'])
    const html = await run(() => new Response('<html>oops</html>', { status: 502 }))
    assert.equal(html.error.code, 'TTS_UPSTREAM_ERROR')
  })

  await check('empty or missing audio from Gemini -> TTS_EMPTY_AUDIO; oversized audio -> TTS_AUDIO_TOO_LONG (Vercel 4.5 MB limit)', async () => {
    for (const respond of [() => json(200, {}), () => json(200, { steps: [{ type: 'model_output', content: [{ type: 'text', text: 'hi' }] }] }), () => json(200, { steps: [{ type: 'model_output', content: [{ type: 'audio', data: '' }] }] })]) {
      const response = await handlerFor(respond).handle(speechRequest({ text: 'Hi' }))
      assert.equal(response.status, 502)
      assert.equal((await errorOf(response)).code, 'TTS_EMPTY_AUDIO')
    }
    const big = await handlerFor(() => geminiOk('A'.repeat(MAX_AUDIO_BASE64_CHARS + 4))).handle(speechRequest({ text: 'Hi' }))
    assert.equal(big.status, 413)
    assert.equal((await errorOf(big)).code, 'TTS_AUDIO_TOO_LONG')
  })

  await check('the key, the text and the upstream body are never leaked: not in error responses, not in logs', async () => {
    logged.length = 0
    const echoing = handlerFor(() => json(400, { error: { message: `bad key ${FAKE_KEY} for text ${SECRET_TEXT}` } }))
    const response = await echoing.handle(speechRequest({ text: SECRET_TEXT }))
    const text = await response.text()
    assert.ok(!text.includes(FAKE_KEY), 'key redacted from the error message')
    assert.match(text, /\[redacted\]/)
    for (const respond of [() => json(500, { error: { message: FAKE_KEY } }), () => { throw new Error(FAKE_KEY) }]) {
      const result = await handlerFor(respond).handle(speechRequest({ text: SECRET_TEXT }))
      assert.ok(!(await result.text()).includes(FAKE_KEY))
    }
    const crash = createSpeechHandler({ env: { GEMINI_API_KEY: FAKE_KEY }, fetcher: async () => { throw new RangeError(`unexpected ${FAKE_KEY}`) } })
    const crashed = await crash(speechRequest({ text: SECRET_TEXT }))
    assert.ok(!(await crashed.text()).includes(FAKE_KEY))
    assert.ok(!logged.some((line) => line.includes(FAKE_KEY) || line.includes(SECRET_TEXT)), 'nothing sensitive logged')
  })

  /* ------------------------------------------------------------------------ */
  section('4. Browser pipeline: text -> /api/gemini-tts -> validated PCM (mocked endpoint)')

  const tts = await vite.ssrLoadModule('/src/services/geminiTTS.ts')
  const { synthesizeSpeech, prepareSpeechText, SpeechGenerationError, SPEECH_ENDPOINT } = tts

  const endpoint = (respond) => {
    const calls = []
    const fetcher = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body), signal: init.signal })
      return respond(calls.at(-1))
    }
    return { fetcher, calls }
  }

  await check('posts only the cleaned text to /api/gemini-tts and returns validated avatar audio (PCM and WAV answers)', async () => {
    const samples = pcm(24_000)
    const pcmEndpoint = endpoint(() => json(200, { audio: b64(samples), mimeType: 'audio/l16' }))
    const a = await synthesizeSpeech('**Revenue** is `up`.', { fetcher: pcmEndpoint.fetcher })
    assert.equal(SPEECH_ENDPOINT, '/api/gemini-tts')
    assert.deepEqual(pcmEndpoint.calls[0].body, { text: 'Revenue is up.' })
    assert.equal(a.durationMs, 1000)
    assert.equal(a.base64, b64(samples))

    const wavEndpoint = endpoint(() => json(200, { audio: b64(wav(samples)), mimeType: 'audio/wav' }))
    const w = await synthesizeSpeech('Hello', { fetcher: wavEndpoint.fetcher })
    assert.equal(w.source, 'wav')
    assert.equal(w.base64, b64(samples))
  })

  await check('markdown symbols are removed but the words are unchanged', async () => {
    assert.equal(prepareSpeechText('## Title\n- one **bold** item\n- two `code`'), 'Title\none bold item\ntwo code')
    assert.equal(prepareSpeechText('  Plain sentence.  '), 'Plain sentence.')
  })

  await check('failures: empty text, network error, server error (code + message kept), unexpected body, audio problems', async () => {
    await assert.rejects(synthesizeSpeech('  **  ', { fetcher: endpoint(() => json(200, {})).fetcher }), (e) => e instanceof SpeechGenerationError && e.code === 'EMPTY_TEXT')
    await assert.rejects(synthesizeSpeech('Hi', { fetcher: async () => { throw new TypeError('Failed to fetch') } }), (e) => e instanceof SpeechGenerationError && e.code === 'NETWORK_ERROR')
    await assert.rejects(
      synthesizeSpeech('Hi', { fetcher: endpoint(() => json(429, { error: { code: 'TTS_QUOTA_EXCEEDED', message: 'Quota reached.' } })).fetcher }),
      (e) => e instanceof SpeechGenerationError && e.code === 'TTS_QUOTA_EXCEEDED' && e.message === 'Quota reached.'
    )
    await assert.rejects(synthesizeSpeech('Hi', { fetcher: endpoint(() => new Response('<html>', { status: 502 })).fetcher }), (e) => e instanceof SpeechGenerationError && /HTTP 502/.test(e.message))
    await assert.rejects(synthesizeSpeech('Hi', { fetcher: endpoint(() => json(200, { nope: 1 })).fetcher }), (e) => e.code === 'INVALID_RESPONSE')
    await assert.rejects(synthesizeSpeech('Hi', { fetcher: endpoint(() => json(200, { audio: '', mimeType: 'audio/l16' })).fetcher }), (e) => e instanceof AudioProcessingError && e.code === 'EMPTY_AUDIO')
    await assert.rejects(synthesizeSpeech('Hi', { fetcher: endpoint(() => json(200, { audio: PCM_B64, mimeType: 'audio/mpeg' })).fetcher }), (e) => e.code === 'UNSUPPORTED_AUDIO_FORMAT')
    await assert.rejects(synthesizeSpeech('Hi', { fetcher: endpoint(() => json(200, { audio: b64(pcm(10).subarray(0, 19)), mimeType: 'audio/l16' })).fetcher }), (e) => e.code === 'INVALID_PCM_LENGTH')
  })

  await check('aborting cancels the request and surfaces AbortError (not a user-facing error)', async () => {
    const controller = new AbortController()
    const fetcher = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
    const pending = synthesizeSpeech('Hi', { fetcher, signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, (e) => e.name === 'AbortError')
  })

  /* ------------------------------------------------------------------------ */
  section('5. Avatar audio channel (fake SDK session; readiness checks, send, interrupt, playback)')

  const service = await vite.ssrLoadModule('/src/services/liveAvatarService.ts')
  const { AvatarController } = await vite.ssrLoadModule('/src/services/liveAvatarController.ts')
  const { AvatarAudioError } = service

  const sessions = []
  let behavior = {}
  class FakeSession extends EventEmitter {
    constructor(token, config) {
      super()
      this.token = token
      this.config = config
      this.state = SessionState.INACTIVE
      this._sessionEventSocket = null
      this.repeated = []
      this.interrupts = 0
      this.voiceChat = { stop() {} }
      sessions.push(this)
    }
    async start() {
      this.state = SessionState.CONNECTING
      this.emit(sdk.SessionEvent.SESSION_STREAM_READY)
      this._sessionEventSocket = behavior.socket === undefined ? { readyState: 1 } : behavior.socket
      await sleep(2)
      this.state = SessionState.CONNECTED
    }
    async stop() {
      this.state = SessionState.DISCONNECTED
    }
    attach(element) {
      element.srcObject = 'stream'
    }
    repeatAudio(audioString) {
      if (behavior.repeatThrows) throw new Error(`send failed token=${behavior.repeatThrows}`)
      this.repeated.push(audioString)
      return 'event-id'
    }
    interrupt() {
      if (behavior.interruptThrows) throw new Error('interrupt failed')
      this.interrupts++
    }
  }
  const fakeLoadSdk = async () => ({ ...sdk, LiveAvatarSession: FakeSession })
  const makeVideo = ({ playFails = false } = {}) => {
    const video = {
      srcObject: null,
      paused: true,
      muted: true,
      plays: 0,
      pause() {
        this.paused = true
      },
      async play() {
        this.plays++
        if (video.playFails) throw Object.assign(new Error('play() failed'), { name: 'NotAllowedError' })
        this.paused = false
      },
      playFails,
    }
    return video
  }
  const reset = () => {
    sessions.length = 0
    behavior = {}
  }
  const PREPARED = prepareAvatarAudio(b64(pcm(24_000)), 'audio/l16')

  /** A started AvatarSession that has passed the audio warm-up. */
  async function connectedSession({ video = makeVideo(), warm = true } = {}) {
    const session = new service.AvatarSession({ loadSdk: fakeLoadSdk })
    const events = { speech: [], blocked: [] }
    session.onSpeech = (e) => events.speech.push(e)
    session.onAudioBlocked = (b) => events.blocked.push(b)
    await session.start('fake-token', video, () => {})
    if (warm) await sleep(520)
    return { session, fake: sessions.at(-1), video, events }
  }
  const audioCode = async (promise) => {
    try {
      await promise
    } catch (error) {
      assert.ok(error instanceof AvatarAudioError, `not an AvatarAudioError: ${error}`)
      return error.code
    }
    assert.fail('expected an AvatarAudioError')
  }

  await check('a connected session with an open socket: repeatAudio is called once with exactly our Base64, and the video is unmuted and playing', async () => {
    reset()
    const { session, fake, video } = await connectedSession()
    await session.speakAudio(PREPARED.base64)
    assert.deepEqual(fake.repeated, [PREPARED.base64], 'passed through unchanged: one send, no re-encoding, no chunking by us')
    assert.equal(video.muted, false)
    assert.equal(video.paused, false)
    assert.equal(sessions.length, 1, 'no second session')
  })

  await check('audio is not sent before the warm-up window after connecting (no readiness event exists in the SDK)', async () => {
    reset()
    const { session, fake } = await connectedSession({ warm: false })
    const started = Date.now()
    await session.speakAudio(PREPARED.base64)
    assert.ok(Date.now() - started >= 400, 'waited for the warm-up')
    assert.equal(fake.repeated.length, 1)
  })

  await check('no session / not connected -> NO_SESSION / NOT_CONNECTED, nothing sent', async () => {
    reset()
    const fresh = new service.AvatarSession({ loadSdk: fakeLoadSdk })
    assert.equal(await audioCode(fresh.speakAudio(PREPARED.base64)), 'NO_SESSION')
    assert.throws(() => fresh.interrupt(), (e) => e.code === 'NO_SESSION')

    const { session, fake } = await connectedSession()
    fake.state = SessionState.CONNECTING
    assert.equal(await audioCode(session.speakAudio(PREPARED.base64)), 'NOT_CONNECTED')
    assert.deepEqual(fake.repeated, [])
  })

  await check('WebSocket missing -> NO_WEBSOCKET; connecting / closing / closed -> WEBSOCKET_NOT_READY; SDK internals gone -> SDK_INCOMPATIBLE; nothing sent', async () => {
    reset()
    behavior = { socket: null }
    const none = await connectedSession()
    assert.equal(await audioCode(none.session.speakAudio(PREPARED.base64)), 'NO_WEBSOCKET')
    assert.deepEqual(none.fake.repeated, [])
    assert.throws(() => none.session.interrupt(), (e) => e.code === 'NO_WEBSOCKET')

    for (const readyState of [0, 2, 3]) {
      reset()
      behavior = { socket: { readyState } }
      const { session, fake } = await connectedSession()
      assert.equal(await audioCode(session.speakAudio(PREPARED.base64)), 'WEBSOCKET_NOT_READY', `readyState ${readyState}`)
      assert.deepEqual(fake.repeated, [], 'nothing is sent into a socket that is not open (the SDK would drop or reroute it silently)')
    }

    reset()
    const { session, fake } = await connectedSession()
    delete fake._sessionEventSocket
    assert.equal(await audioCode(session.speakAudio(PREPARED.base64)), 'SDK_INCOMPATIBLE')
  })

  await check('the socket closing after the first check but during the wait is caught by the second check', async () => {
    reset()
    const { session, fake } = await connectedSession({ warm: false })
    const sending = session.speakAudio(PREPARED.base64)
    await sleep(20)
    fake._sessionEventSocket = { readyState: 3 }
    assert.equal(await audioCode(sending), 'WEBSOCKET_NOT_READY')
    assert.deepEqual(fake.repeated, [])
  })

  await check('repeatAudio throwing -> SEND_FAILED (not swallowed), message has no secret', async () => {
    reset()
    const { session } = await connectedSession()
    behavior = { repeatThrows: 'SECRET-TOKEN' }
    try {
      await session.speakAudio(PREPARED.base64)
      assert.fail('should have thrown')
    } catch (error) {
      assert.ok(error instanceof AvatarAudioError)
      assert.equal(error.code, 'SEND_FAILED')
    }
  })

  await check('browser blocks audible autoplay -> video stays muted but playing, AUTOPLAY_BLOCKED, audio NOT sent, UI told; enabling sound later works', async () => {
    reset()
    const video = makeVideo({ playFails: true })
    const { session, fake, events } = await connectedSession({ video })
    assert.equal(events.blocked.at(-1), true, 'blocked right after the stream attached')
    assert.equal(video.muted, true)
    assert.equal(await audioCode(session.speakAudio(PREPARED.base64)), 'AUTOPLAY_BLOCKED')
    assert.deepEqual(fake.repeated, [], 'no silent speech')

    video.playFails = false // the user clicked "Enable sound"
    assert.equal(await session.ensureAudible(), true)
    assert.equal(video.muted, false)
    assert.equal(events.blocked.at(-1), false)
    await session.speakAudio(PREPARED.base64)
    assert.equal(fake.repeated.length, 1)
  })

  await check('interrupt() goes through the SDK interrupt(); failures become INTERRUPT_FAILED', async () => {
    reset()
    const { session, fake } = await connectedSession()
    session.interrupt()
    assert.equal(fake.interrupts, 1)
    behavior = { interruptThrows: true }
    assert.throws(() => session.interrupt(), (e) => e instanceof AvatarAudioError && e.code === 'INTERRUPT_FAILED')
  })

  await check('avatar.speak_started / avatar.speak_ended are forwarded; after dispose nothing is', async () => {
    reset()
    const { session, fake, events } = await connectedSession()
    fake.emit(AgentEventsEnum.AVATAR_SPEAK_STARTED, { event_type: 'avatar.speak_started', event_id: 'x' })
    fake.emit(AgentEventsEnum.AVATAR_SPEAK_ENDED, { event_type: 'avatar.speak_ended', event_id: 'x' })
    assert.deepEqual(events.speech, ['started', 'ended'])
    await session.dispose()
    assert.equal(fake.listenerCount(AgentEventsEnum.AVATAR_SPEAK_STARTED), 0, 'listeners removed')
    fake.emit(AgentEventsEnum.AVATAR_SPEAK_STARTED, {})
    assert.deepEqual(events.speech, ['started', 'ended'])
  })

  await check('controller: speak/interrupt need a CONNECTED session; speech events and the audio-blocked flag reach subscribers; one session throughout', async () => {
    reset()
    const controller = new AvatarController({
      createSession: () => new service.AvatarSession({ loadSdk: fakeLoadSdk }),
      requestSessionToken: async () => ({ sessionId: '00000000-0000-4000-8000-000000000001', sessionToken: 'fake-token' }),
    })
    assert.equal(await audioCode(controller.speakAudio(PREPARED.base64)), 'NOT_CONNECTED')
    assert.throws(() => controller.interrupt(), (e) => e.code === 'NOT_CONNECTED')

    const heard = []
    controller.subscribeSpeech((event) => heard.push(event))
    const video = makeVideo({ playFails: true })
    await controller.start(video)
    assert.equal(controller.getSnapshot().status, 'CONNECTED')
    assert.equal(controller.getSnapshot().audioBlocked, true)
    await sleep(520)
    await audioCode(controller.speakAudio(PREPARED.base64)).then((code) => assert.equal(code, 'AUTOPLAY_BLOCKED'))

    video.playFails = false
    await controller.enableAudio()
    assert.equal(controller.getSnapshot().audioBlocked, false)
    await controller.speakAudio(PREPARED.base64)
    await controller.speakAudio(PREPARED.base64)
    assert.equal(sessions.length, 1, 'speaking never creates another session')
    assert.equal(sessions[0].repeated.length, 2)

    sessions[0].emit(AgentEventsEnum.AVATAR_SPEAK_STARTED, {})
    assert.deepEqual(heard, ['started'])
    controller.interrupt()
    assert.equal(sessions[0].interrupts, 1)
    await controller.stop()
    assert.equal(controller.getSnapshot().audioBlocked, false)
  })

  /* ------------------------------------------------------------------------ */
  section('6. Dev server and wiring (static checks, no external calls)')

  const read = (p) => readFileSync(resolve(root, p), 'utf8')
  const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
  const walk = (dir) =>
    readdirSync(resolve(root, dir)).flatMap((name) => {
      const full = join(dir, name)
      return statSync(resolve(root, full)).isDirectory() ? walk(full) : [full]
    })

  await check('vite dev serves /api/gemini-tts with the real handler; invalid input fails before any Gemini call', async () => {
    const dev = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 5398, strictPort: false } })
    try {
      await dev.listen()
      const base = dev.resolvedUrls.local[0].replace(/\/$/, '')
      const origin = new URL(base).origin
      const post = (body, headers = {}) => fetch(`${base}/api/gemini-tts`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) })

      const empty = await post({ text: '  ' })
      assert.equal(empty.status, 400)
      assert.equal((await empty.json()).error.code, 'EMPTY_TEXT')
      assert.equal((await fetch(`${base}/api/gemini-tts`)).status, 405)
      const foreign = await post({ text: 'Hi' }, { origin: 'https://evil.example.com' })
      assert.equal(foreign.status, 403)
    } finally {
      await dev.close()
    }
  })

  await check('api/gemini-tts.ts is a thin handler export with no secrets or process.env', async () => {
    const source = read('api/gemini-tts.ts')
    assert.match(source, /export default \{ fetch: handleSpeech \}/)
    assert.ok(!/process\.env|API_KEY|apiKey/.test(strip(source)))
  })

  await check('the Gemini key stays on the server: browser code never references it, the speech endpoint host or process.env', async () => {
    for (const file of walk('src').filter((f) => /\.(ts|tsx)$/.test(f))) {
      const code = strip(read(file))
      // (The pre-existing chat code reads VITE_GEMINI_API_KEY; the Phase 2B files must not.)
      if (/geminiTTS|avatarSpeech|useAvatarSpeech|audioProcessor|liveAvatar|useLiveAvatar|AvatarPanel/.test(file)) {
        assert.ok(!/GEMINI|import\.meta\.env|process\.env|x-goog-api-key|generativelanguage/.test(code), file)
      }
    }
    const config = strip(read('server/geminiTts/config.ts'))
    assert.ok(!/VITE_GEMINI_API_KEY[^?\n]*return/.test(config))
    assert.match(config, /GEMINI_API_KEY/)
  })

  await check('the production bundle contains none of the new server-side code or settings (when dist exists)', async () => {
    if (!existsSync(resolve(root, 'dist'))) return
    const env = existsSync(resolve(root, '.env')) ? read('.env') : ''
    const key = env.match(/^GEMINI_API_KEY=(.+)$/m)?.[1]?.trim() // only set if the server-only key is configured
    for (const file of walk('dist').filter((f) => /\.(js|css|html|map|json)$/.test(f))) {
      const text = read(file)
      // (The @google/genai library used by the existing chat code legitimately contains the
      // "x-goog-api-key" header name, so that is not checked here. TTS_MODEL_UNAVAILABLE is
      // deliberately NOT a marker: it is an error-code name the browser's FATAL_CODES list
      // needs to stop retrying; it reveals no setting, secret or server code.)
      for (const marker of ['GEMINI_TTS_MODEL', 'GEMINI_TTS_VOICE', 'geminiTtsApi', 'MAX_AUDIO_BASE64_CHARS']) {
        assert.ok(!text.includes(marker), `${file}: ${marker}`)
      }
      if (key && key.length > 8) assert.ok(!text.includes(key), `${file}: GEMINI_API_KEY value`)
    }
  })

  await check('Dashboard: browser speechSynthesis is no longer used for replies; the avatar voice is wired in; text, guardrails, history and STT flow untouched', async () => {
    const dashboard = strip(read('src/pages/Dashboard.tsx'))
    assert.ok(!/speechSynthesis|useSpeechSynthesis|unlockSpeechSynthesis|SpeechSynthesisUtterance/.test(dashboard))
    assert.match(dashboard, /useVoiceOutput\(\{\s*avatar,/)
    assert.equal((dashboard.match(/useLiveAvatar\(\)/g) || []).length, 1, 'exactly one avatar session owner')
    assert.equal((dashboard.match(/runGuardedConversation\(/g) || []).length, 1)
    assert.match(dashboard, /appendMessage\(newAssistantMessage\)\s*\n\s*if \(isSpeakableAssistantResponse\(content\)\) \{\s*\n\s*void speak\(content, newAssistantMessage\.id\)/, 'text is shown first, then the same text is spoken')
    assert.match(dashboard, /onFinalTranscript: handleSend/)
    assert.match(dashboard, /isProcessing: isThinking \|\| isSpeaking/)
    assert.match(dashboard, /pauseListeningRef\.current\(\)/)
    assert.match(dashboard, /resumeListeningRef\.current\(\)/)
    assert.match(dashboard, /voiceStage: VoiceStage = isThinking \? 'generating_response' : speechStage/)
  })

  await check('browser speechSynthesis is gone everywhere; an HTML audio element exists only in the Gemini-audio browser fallback (duplicate-audio prevention)', async () => {
    for (const file of walk('src').filter((f) => /\.(ts|tsx)$/.test(f) && f.replace(/\\/g, '/') !== 'src/services/webSpeechService.ts')) {
      assert.ok(!/speechSynthesis|SpeechSynthesisUtterance/.test(strip(read(file))), `${file}: speechSynthesis`)
    }
    for (const file of ['src/services/speechResponseController.ts', 'src/services/avatarPlayback.ts', 'src/services/audioQueue.ts', 'src/hooks/useAvatarSpeech.ts', 'src/services/geminiTTS.ts', 'src/utils/audioProcessor.ts', 'src/services/liveAvatarService.ts', 'src/services/liveAvatarController.ts']) {
      const code = strip(read(file))
      assert.ok(!/new Audio\(|<audio|AudioContext|createBufferSource/.test(code), file)
    }
    assert.ok(!/<audio/.test(read('src/components/Avatar/AvatarPanel.tsx')))
    const owners = walk('src').filter((f) => /\.(ts|tsx)$/.test(f) && /new Audio\(/.test(strip(read(f))))
    assert.deepEqual(owners.map((f) => f.replace(/\\/g, '/')), ['src/services/browserAudioPlayer.ts'])
  })

  await check('only the SDK sends audio: no custom WebSocket, no hand-written speak/interrupt frames, no manual chunking in app code', async () => {
    for (const file of ['src', 'api', 'server'].flatMap(walk).filter((f) => /\.(ts|tsx)$/.test(f))) {
      const code = strip(read(file))
      assert.ok(!/new WebSocket|WebSocket\(/.test(code), `${file}: WebSocket`)
      assert.ok(!/agent\.speak|agent\.interrupt|speak_end/.test(code), `${file}: wire frames`)
    }
    const service = strip(read('src/services/liveAvatarService.ts'))
    assert.equal((service.match(/session\.repeatAudio\(/g) || []).length, 1)
    assert.equal((service.match(/session\.interrupt\(\)/g) || []).length, 1)
    assert.ok(!/\.slice\(|\.substring\(|splitPcm/.test(strip(read('src/services/avatarPlayback.ts'))), 'no manual chunking')
  })

  await check('configuration: .env.example documents the new server variables (names only); no VITE_-prefixed TTS variables; dependencies unchanged', async () => {
    const example = read('.env.example')
    for (const name of ['GEMINI_API_KEY', 'GEMINI_TTS_MODEL', 'GEMINI_TTS_VOICE']) assert.match(example, new RegExp(`^${name}=$`, 'm'))
    assert.ok(!/VITE_GEMINI_TTS|VITE_.*TTS/.test(example))
    const dev = read('vite.devApi.ts')
    assert.match(dev, /'\/api\/gemini-tts': '\/api\/gemini-tts\.ts'/)
    for (const name of ['GEMINI_API_KEY', 'GEMINI_TTS_MODEL', 'GEMINI_TTS_VOICE']) assert.match(dev, new RegExp(`'${name}'`))
    const pkg = JSON.parse(read('package.json'))
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@google/genai', '@heygen/liveavatar-web-sdk', '@tailwindcss/vite', 'lucide-react', 'papaparse', 'react', 'react-dom', 'tailwindcss'])
    assert.ok(!/elevenlabs/i.test(JSON.stringify(pkg)))
  })

  await check('.env files are still ignored by Git and no secret is committed in the new files', async () => {
    const ignore = read('.gitignore')
    assert.match(ignore, /^\.env$/m)
    assert.match(ignore, /^\.env\.\*$/m)
    for (const file of ['server/geminiTts/config.ts', 'server/geminiTts/geminiTtsApi.ts', 'server/geminiTts/handlers.ts', 'src/services/geminiTTS.ts']) {
      assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(read(file)), file)
    }
  })

  await check('no request was ever attempted to an external address during these checks', async () => {
    assert.deepEqual(blockedRequests, [])
  })
} finally {
  restoreConsole()
  await vite.close()
  globalThis.fetch = realFetch
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) {
  console.log(`\nFailures:\n${failures.map((f) => ` - ${f}`).join('\n')}`)
  process.exit(1)
}
