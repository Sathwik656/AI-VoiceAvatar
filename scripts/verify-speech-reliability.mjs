/**
 * Offline verification of Phase 2C: voice reliability, audio queue, interruption,
 * browser fallback and session lifecycle.
 *
 * NO external API is contacted and no real audio is played. Gemini is a fake
 * function, the avatar port and SDK session are fakes, the browser <audio>
 * element is a fake, every credential is a fake string, all audio is synthetic,
 * and a guard replaces global fetch so a request to a non-local address fails
 * the run.
 *
 *   npm run verify:reliability
 *
 * What this proves: segmentation, audio validation, queue rules, ordering, the
 * absence of overlap, interruption and stale-result handling, the avatar /
 * browser routing decision, the browser fallback (Blob URL lifecycle), and the
 * avatar session lifecycle. What it CANNOT prove: that Gemini accepts the
 * requests, that LiveAvatar plays the audio, lip-sync, whether real
 * `speak_started` / `speak_ended` events arrive when expected, or that a real
 * browser plays the generated WAV. Those need the manual tests.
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
/** Waits (polling) until `fn()` is truthy, so tests do not depend on exact timer ordering. */
async function until(fn, what, timeoutMs = 2_000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for: ${what}`)
    await sleep(2)
  }
}

/* ----------------------------- synthetic audio ------------------------------ */

function tone(samples, rate = 24_000) {
  const bytes = new Uint8Array(samples * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12_000), true)
  return bytes
}
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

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

try {
  /* ------------------------------------------------------------------------ */
  section('1. Audio processing (synthetic data): validation, size limit, WAV wrapping')

  const audioMod = await vite.ssrLoadModule('/src/utils/audioProcessor.ts')
  const { prepareAvatarAudio, AudioProcessingError, pcmToWav, MAX_AVATAR_AUDIO_BYTES, parseWav } = audioMod
  const codeOf = (fn) => {
    try {
      fn()
    } catch (error) {
      assert.ok(error instanceof AudioProcessingError, `not an AudioProcessingError: ${error}`)
      return error.code
    }
    assert.fail('expected an AudioProcessingError')
  }

  await check('valid PCM keeps its bytes (exposed as `pcm`) and its Base64 unchanged', async () => {
    const samples = tone(2_400)
    const input = b64(samples)
    const result = prepareAvatarAudio(input, 'audio/l16')
    assert.equal(result.base64, input)
    assert.deepEqual(Array.from(result.pcm), Array.from(samples))
    assert.equal(result.byteLength, samples.length)
    assert.equal(result.durationMs, 100)
  })

  await check('empty, odd-length, invalid Base64 and unsupported MIME types are rejected with distinct codes', async () => {
    assert.equal(codeOf(() => prepareAvatarAudio('', 'audio/l16')), 'EMPTY_AUDIO')
    assert.equal(codeOf(() => prepareAvatarAudio(b64(new Uint8Array(3)), 'audio/l16')), 'INVALID_PCM_LENGTH')
    assert.equal(codeOf(() => prepareAvatarAudio('@@not-base64@@', 'audio/l16')), 'INVALID_BASE64')
    assert.equal(codeOf(() => prepareAvatarAudio(b64(tone(100)), 'audio/mpeg')), 'UNSUPPORTED_AUDIO_FORMAT')
  })

  await check('oversized audio is refused (AUDIO_TOO_LARGE), never truncated; the limit is configurable', async () => {
    assert.equal(codeOf(() => prepareAvatarAudio(b64(tone(2_400)), 'audio/l16', { maxBytes: 4_000 })), 'AUDIO_TOO_LARGE')
    const ok = prepareAvatarAudio(b64(tone(2_400)), 'audio/l16', { maxBytes: 4_800 })
    assert.equal(ok.byteLength, 4_800, 'exactly at the limit is accepted, whole')
    assert.ok(MAX_AVATAR_AUDIO_BYTES * 4 / 3 < 4_500_000, 'the default limit keeps one response within the 4.5 MB Vercel limit once Base64-encoded')
    const huge = new Uint8Array(MAX_AVATAR_AUDIO_BYTES + 2)
    assert.equal(codeOf(() => prepareAvatarAudio(b64(huge), 'audio/l16')), 'AUDIO_TOO_LARGE')
  })

  await check('pcmToWav writes a valid 24 kHz / 16-bit / mono header and round-trips through the WAV parser', async () => {
    const samples = tone(1_200)
    const wav = pcmToWav(samples)
    assert.equal(wav.length, 44 + samples.length)
    const text = (o, n) => Buffer.from(wav.slice(o, o + n)).toString('ascii')
    assert.equal(text(0, 4), 'RIFF')
    assert.equal(text(8, 4), 'WAVE')
    assert.equal(text(12, 4), 'fmt ')
    assert.equal(text(36, 4), 'data')
    const view = new DataView(wav.buffer)
    assert.equal(view.getUint32(4, true), 36 + samples.length)
    assert.equal(view.getUint16(20, true), 1)
    assert.equal(view.getUint16(22, true), 1)
    assert.equal(view.getUint32(24, true), 24_000)
    assert.equal(view.getUint32(28, true), 48_000)
    assert.equal(view.getUint16(34, true), 16)
    assert.equal(view.getUint32(40, true), samples.length)
    const parsed = parseWav(wav)
    assert.deepEqual(Array.from(parsed.pcm ?? parsed.data ?? []), Array.from(samples))
    const again = prepareAvatarAudio(b64(wav), 'audio/wav')
    assert.deepEqual(Array.from(again.pcm), Array.from(samples))
  })

  /* ------------------------------------------------------------------------ */
  section('2. Text segmentation')

  const { segmentText, DEFAULT_SEGMENT_LIMITS } = await vite.ssrLoadModule('/src/utils/textSegmenter.ts')
  const squash = (text) => text.replace(/\s+/g, ' ').trim()

  await check('a short reply is exactly one segment with its text unchanged', async () => {
    const result = segmentText('Revenue rose 12% in the north. Costs were flat.')
    assert.deepEqual(result.segments, ['Revenue rose 12% in the north. Costs were flat.'])
    assert.equal(result.omittedSegments, 0)
    assert.equal(result.omittedChars, 0)
  })

  await check('empty / whitespace input gives no segments', async () => {
    assert.deepEqual(segmentText('').segments, [])
    assert.deepEqual(segmentText('   \n\n ').segments, [])
  })

  await check('a long multi-sentence reply splits into segments within the limit, in order, with nothing lost', async () => {
    const sentences = Array.from({ length: 30 }, (_, i) => `Route ${i + 1} carried ${1000 + i} passengers during the quarter.`)
    const text = sentences.join(' ')
    const limits = { maxSegmentChars: 200, minSegmentChars: 40, maxSegments: 50, maxTotalChars: 10_000 }
    const result = segmentText(text, limits)
    assert.ok(result.segments.length > 3)
    for (const segment of result.segments) assert.ok(segment.length <= 200, `segment too long (${segment.length})`)
    assert.equal(result.segments.join(' '), text, 'the segments, in order, rebuild the original text exactly')
    assert.equal(result.omittedSegments, 0)
  })

  await check('segments end on sentence punctuation; no sentence is split when it fits', async () => {
    const text = Array.from({ length: 12 }, (_, i) => `Question number ${i + 1} is answered here, clearly!`).join(' ')
    const result = segmentText(text, { maxSegmentChars: 120, minSegmentChars: 20, maxSegments: 20, maxTotalChars: 5_000 })
    for (const segment of result.segments) assert.match(segment, /[.!?]$/, segment)
    assert.equal(result.segments.join(' '), text)
  })

  await check('abbreviations, initials, decimals and list markers do not end a sentence', async () => {
    const text = 'Dr. Smith met Mr. Jones in the U.S. last week. The total was 3.5 million. J. K. Rowling agreed. 1. First item. 2. Second item.'
    const result = segmentText(text, { maxSegmentChars: 40, minSegmentChars: 5, maxSegments: 30, maxTotalChars: 5_000 })
    for (const segment of result.segments) {
      assert.ok(!/(^|\s)(Dr|Mr|U\.S|J|K)\.$/.test(segment), `ended on an abbreviation: "${segment}"`)
      assert.ok(!/\b3\.$/.test(segment) && !/^5 million/.test(segment), `split a decimal: "${segment}"`)
      assert.ok(!/(^|\s)[12]\.$/.test(segment), `ended on a list marker: "${segment}"`)
    }
    assert.equal(result.segments.join(' '), text)
  })

  await check('a very long sentence is split at clause/word boundaries: no mid-word cut, nothing lost', async () => {
    const words = Array.from({ length: 400 }, (_, i) => `word${i}`)
    const text = `${words.slice(0, 200).join(' ')}, ${words.slice(200).join(' ')}.`
    const result = segmentText(text, { maxSegmentChars: 150, minSegmentChars: 30, maxSegments: 100, maxTotalChars: 20_000 })
    assert.ok(result.segments.length > 5)
    for (const segment of result.segments) {
      assert.ok(segment.length <= 150)
      for (const word of segment.split(/\s+/)) assert.match(word, /^word\d+[,.]?$/, `broken word: ${word}`)
    }
    assert.equal(squash(result.segments.join(' ')), text)
  })

  await check('only a single unbroken token longer than the limit is cut (documented exception); still nothing lost', async () => {
    const token = 'x'.repeat(1_300)
    const result = segmentText(token, { maxSegmentChars: 500, minSegmentChars: 50, maxSegments: 10, maxTotalChars: 5_000 })
    assert.deepEqual(result.segments.map((s) => s.length), [500, 500, 300])
    assert.equal(result.segments.join(''), token)
  })

  await check('no excessively short segments: short sentences are merged into neighbours', async () => {
    const text = 'Yes. No. Maybe. Sure. Fine. Okay. Right. Good. Done. Great. Nice. Cool.'
    const result = segmentText(text, { maxSegmentChars: 40, minSegmentChars: 15, maxSegments: 20, maxTotalChars: 1_000 })
    assert.ok(result.segments.length < 6)
    for (const segment of result.segments.slice(0, -1)) assert.ok(segment.length >= 15, `too short: "${segment}"`)
    assert.equal(result.segments.join(' '), text)
  })

  await check('maxSegments: extra segments are reported (count and characters), never silently dropped', async () => {
    const text = Array.from({ length: 20 }, (_, i) => `This is sentence number ${i + 1} of the long reply.`).join(' ')
    const result = segmentText(text, { maxSegmentChars: 60, minSegmentChars: 10, maxSegments: 3, maxTotalChars: 100_000 })
    assert.equal(result.segments.length, 3)
    assert.ok(result.omittedSegments > 0)
    assert.ok(result.omittedChars > 0)
    const spokenChars = result.segments.join(' ').length
    assert.ok(spokenChars + result.omittedChars <= result.totalChars + 3 * 2 && spokenChars + result.omittedChars >= result.totalChars - 25, 'spoken + omitted accounts for the whole text')
    assert.ok(text.startsWith(result.segments.join(' ')), 'the kept part is the beginning of the reply')
  })

  await check('maxTotalChars is enforced and reported; always room for one full segment', async () => {
    const text = Array.from({ length: 20 }, (_, i) => `This is sentence number ${i + 1} of the long reply.`).join(' ')
    const result = segmentText(text, { maxSegmentChars: 100, minSegmentChars: 20, maxSegments: 100, maxTotalChars: 250 })
    assert.ok(result.segments.join(' ').length <= 250)
    assert.ok(result.omittedSegments > 0)
    const tiny = segmentText(text, { maxSegmentChars: 100, minSegmentChars: 20, maxSegments: 100, maxTotalChars: 10 })
    assert.ok(tiny.segments.length >= 1, 'a limit below one segment still speaks the first segment')
  })

  await check('invalid limits fall back to the defaults instead of breaking', async () => {
    const result = segmentText('Hello there. General Kenobi.', { maxSegmentChars: NaN, maxSegments: -3, maxTotalChars: 0 })
    assert.deepEqual(result.segments, ['Hello there. General Kenobi.'])
    assert.ok(DEFAULT_SEGMENT_LIMITS.maxSegmentChars >= 400 && DEFAULT_SEGMENT_LIMITS.maxSegmentChars <= 600)
  })

  /* ------------------------------------------------------------------------ */
  section('3. Queue manager (SpeechQueue)')

  const { SpeechQueue, segmentIdFor } = await vite.ssrLoadModule('/src/services/audioQueue.ts')

  await check('IDs belong to the application (response and segment IDs, not LiveAvatar event IDs)', async () => {
    const queue = new SpeechQueue('resp-7', ['a', 'b', 'c'])
    assert.deepEqual(queue.segments.map((s) => s.id), ['resp-7-seg-0', 'resp-7-seg-1', 'resp-7-seg-2'])
    assert.equal(segmentIdFor('resp-7', 1), 'resp-7-seg-1')
    assert.ok(queue.segments.every((s) => s.responseId === 'resp-7' && s.status === 'pending'))
  })

  await check('segments are processed in order; only one plays at a time (no overlap)', async () => {
    const queue = new SpeechQueue('r', ['a', 'b', 'c'])
    const [a, b] = queue.segments
    assert.equal(queue.startPlaying(a.id, 'avatar'), true)
    assert.equal(queue.startPlaying(b.id, 'avatar'), false, 'a second segment cannot start while one is playing')
    assert.equal(queue.current.id, a.id)
    assert.deepEqual(queue.pending.map((s) => s.id), ['r-seg-1', 'r-seg-2'])
    queue.complete(a.id, 'confirmed')
    assert.equal(queue.current, null)
    assert.equal(queue.next().id, b.id)
    assert.equal(queue.startPlaying(b.id, 'browser'), true)
    assert.equal(queue.get(b.id).target, 'browser')
  })

  await check('a failed or cancelled segment does not change the others', async () => {
    const queue = new SpeechQueue('r', ['a', 'b', 'c'])
    const [a, b, c] = queue.segments
    queue.fail(a.id, 'boom')
    assert.equal(queue.get(a.id).status, 'failed')
    assert.equal(queue.get(a.id).error, 'boom')
    assert.equal(queue.get(b.id).status, 'pending')
    queue.startPlaying(b.id, 'avatar')
    queue.complete(b.id, 'estimated')
    queue.startPlaying(c.id, 'avatar')
    queue.complete(c.id, 'unconfirmed')
    assert.deepEqual(queue.summary(), { total: 3, completed: 2, failed: 1, cancelled: 0 })
    assert.equal(queue.isDone, true)
  })

  await check('cancel() clears everything unfinished once, freezes the queue and ignores stale updates', async () => {
    const queue = new SpeechQueue('r', ['a', 'b', 'c'])
    const [a, b, c] = queue.segments
    queue.startPlaying(a.id, 'avatar')
    queue.complete(a.id, 'confirmed')
    queue.startPlaying(b.id, 'avatar')
    assert.equal(queue.cancel(), 2, 'the playing segment and the pending one')
    assert.equal(queue.cancel(), 0, 'repeating is harmless')
    assert.equal(queue.isCancelled, true)
    assert.equal(queue.get(a.id).status, 'completed', 'finished work is not rewritten')
    assert.equal(queue.get(b.id).status, 'cancelled')
    assert.equal(queue.get(c.id).status, 'cancelled')
    // stale callbacks arriving after the cancel change nothing
    queue.complete(b.id, 'confirmed')
    queue.fail(c.id, 'late')
    queue.setStage(c.id, 'ready')
    assert.equal(queue.startPlaying(c.id, 'avatar'), false)
    assert.equal(queue.get(b.id).status, 'cancelled')
    assert.equal(queue.get(c.id).status, 'cancelled')
    assert.equal(queue.pending.length, 0)
  })

  await check('requeue() returns an interrupted segment to the queue so it can continue in the browser', async () => {
    const queue = new SpeechQueue('r', ['a'])
    const [a] = queue.segments
    queue.startPlaying(a.id, 'avatar')
    queue.requeue(a.id)
    assert.equal(queue.current, null)
    assert.equal(queue.startPlaying(a.id, 'browser'), true)
    assert.equal(queue.get(a.id).target, 'browser')
  })

  await check('the returned segments are copies (callers cannot corrupt the queue)', async () => {
    const queue = new SpeechQueue('r', ['a'])
    queue.segments[0].status = 'completed'
    assert.equal(queue.get('r-seg-0').status, 'pending')
  })

  /* ------------------------------------------------------------------------ */
  section('4. Browser playback (fake <audio> element and Blob URLs)')

  const { BrowserAudioPlayer, BrowserPlaybackError } = await vite.ssrLoadModule('/src/services/browserAudioPlayer.ts')

  function browserRig({ playError = null, playMs = 20, hold = false, watchdogGraceMs = 60 } = {}) {
    const state = { elements: [], urls: new Map(), revoked: [], created: 0, playError, playMs, hold }
    class FakeAudio {
      constructor() {
        this.src = ''
        this.preload = ''
        this.listeners = { ended: new Set(), error: new Set() }
        this.paused = true
        this.playCalls = 0
        this.loaded = 0
        this.removed = []
        state.elements.push(this)
      }
      addEventListener(type, fn) {
        this.listeners[type]?.add(fn)
      }
      removeEventListener(type, fn) {
        this.listeners[type]?.delete(fn)
      }
      fire(type) {
        for (const fn of [...this.listeners[type]]) fn()
      }
      async play() {
        this.playCalls++
        if (state.playError) throw Object.assign(new Error('play failed'), { name: state.playError })
        this.paused = false
        if (!state.hold) setTimeout(() => !this.paused && this.fire('ended'), state.playMs)
      }
      pause() {
        this.paused = true
      }
      removeAttribute(name) {
        this.removed.push(name)
        if (name === 'src') this.src = ''
      }
      load() {
        this.loaded++
      }
    }
    const player = new BrowserAudioPlayer({
      createAudio: () => new FakeAudio(),
      createObjectUrl: (blob) => {
        const url = `blob:fake-${++state.created}`
        state.urls.set(url, blob)
        return url
      },
      revokeObjectUrl: (url) => state.revoked.push(url),
      watchdogGraceMs,
    })
    return { player, state }
  }
  const audioFor = (text, durationMs = 30) => ({ base64: `A(${text})`, pcm: Uint8Array.from(Buffer.from(text.padEnd(Math.ceil(text.length / 2) * 2))), byteLength: text.length, durationMs, source: 'pcm' })
  const blobText = async (blob) => Buffer.from(await blob.arrayBuffer()).subarray(44).toString().trim()

  await check('plays the Gemini audio as a WAV Blob URL, reports confirmed completion and releases the URL and element', async () => {
    const { player, state } = browserRig()
    const controller = new AbortController()
    let playing = 0
    const completion = await player.play(audioFor('Hello browser'), controller.signal, () => playing++)
    assert.equal(completion, 'confirmed')
    assert.equal(playing, 1)
    const [url] = [...state.urls.keys()]
    const blob = state.urls.get(url)
    assert.equal(blob.type, 'audio/wav')
    const bytes = Buffer.from(await blob.arrayBuffer())
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.equal(await blobText(blob), 'Hello browser', 'the same audio bytes the avatar would have received')
    assert.deepEqual(state.revoked, [url], 'the Blob URL is revoked when playback ends')
    const element = state.elements[0]
    assert.equal(element.src, '', 'the element is released')
    assert.ok(element.removed.includes('src') && element.loaded === 1)
    assert.equal(element.listeners.ended.size + element.listeners.error.size, 0, 'listeners removed')
    assert.equal(player.isPlaying, false)
  })

  await check('stop() ends playback (AbortError), pauses the element and revokes the URL', async () => {
    const { player, state } = browserRig({ hold: true })
    const controller = new AbortController()
    const playing = player.play(audioFor('Long'), controller.signal, () => {})
    await until(() => state.elements[0]?.playCalls === 1, 'play started')
    assert.equal(player.isPlaying, true)
    player.stop()
    await assert.rejects(playing, (e) => e.name === 'AbortError')
    assert.equal(state.elements[0].paused, true)
    assert.equal(state.revoked.length, 1)
    assert.equal(player.isPlaying, false)
    player.stop() // twice is fine
    assert.equal(state.revoked.length, 1)
  })

  await check('starting a new segment first stops the previous one: never two at once, no leaked URL', async () => {
    const { player, state } = browserRig({ hold: true })
    const first = player.play(audioFor('one'), new AbortController().signal, () => {})
    first.catch(() => {})
    await until(() => state.elements[0]?.playCalls === 1, 'first started')
    const second = player.play(audioFor('two'), new AbortController().signal, () => {})
    second.catch(() => {})
    await assert.rejects(first, (e) => e.name === 'AbortError')
    assert.equal(state.elements[0].paused, true)
    assert.equal(state.revoked.length, 1, 'the first URL was revoked before the second played')
    await until(() => state.elements[1]?.playCalls === 1, 'second started')
    state.elements[1].fire('ended')
    assert.equal(await second, 'confirmed')
    assert.equal(state.revoked.length, 2)
  })

  await check('an aborted signal rejects immediately without creating audio; aborting mid-play stops it', async () => {
    const { player, state } = browserRig({ hold: true })
    const already = new AbortController()
    already.abort()
    await assert.rejects(player.play(audioFor('x'), already.signal, () => {}), (e) => e.name === 'AbortError')
    assert.equal(state.elements.length, 0)
    assert.equal(state.created, 0)

    const live = new AbortController()
    const playing = player.play(audioFor('y'), live.signal, () => {})
    await until(() => state.elements[0]?.playCalls === 1, 'started')
    live.abort()
    await assert.rejects(playing, (e) => e.name === 'AbortError')
    assert.equal(state.revoked.length, 1)
  })

  await check('autoplay refusal -> AUTOPLAY_BLOCKED; other play() failures and element errors -> PLAYBACK_FAILED; resources released', async () => {
    const blocked = browserRig({ playError: 'NotAllowedError' })
    await assert.rejects(blocked.player.play(audioFor('a'), new AbortController().signal, () => {}), (e) => e instanceof BrowserPlaybackError && e.code === 'AUTOPLAY_BLOCKED')
    assert.equal(blocked.state.revoked.length, 1)

    const failed = browserRig({ playError: 'NotSupportedError' })
    await assert.rejects(failed.player.play(audioFor('a'), new AbortController().signal, () => {}), (e) => e.code === 'PLAYBACK_FAILED')
    assert.equal(failed.state.revoked.length, 1)

    const errored = browserRig({ hold: true })
    const playing = errored.player.play(audioFor('a'), new AbortController().signal, () => {})
    await until(() => errored.state.elements[0]?.playCalls === 1, 'started')
    errored.state.elements[0].fire('error')
    await assert.rejects(playing, (e) => e.code === 'PLAYBACK_FAILED')
    assert.equal(errored.state.revoked.length, 1)
  })

  await check('a stuck element is caught by the watchdog (audio duration + grace), never left "playing"', async () => {
    const { player, state } = browserRig({ hold: true, watchdogGraceMs: 40 })
    const started = Date.now()
    await assert.rejects(player.play(audioFor('stuck', 20), new AbortController().signal, () => {}), (e) => e.code === 'PLAYBACK_FAILED')
    assert.ok(Date.now() - started >= 55)
    assert.equal(state.revoked.length, 1)
    assert.equal(player.isPlaying, false)
  })

  /* ------------------------------------------------------------------------ */
  section('5. Avatar playback (fake avatar port): events, completion levels, cancellation')

  const { AvatarPlayback, AvatarPlaybackLostError } = await vite.ssrLoadModule('/src/services/avatarPlayback.ts')
  const { AvatarAudioError } = await vite.ssrLoadModule('/src/services/liveAvatarService.ts')
  const FAST = { fallbackGraceMs: 30, endGraceMs: 30, startWarningMs: 60_000 }

  function portRig(overrides = {}) {
    const listeners = new Set()
    const port = {
      channelOk: true,
      sent: [],
      interrupts: 0,
      sendFails: null,
      interruptFails: false,
      sendDelay: 0,
      /** When set, the fake avatar reports speak_started/ended on its own, `play` ms long. */
      autoPlayMs: null,
      hold: false,
      getAudioChannelStatus() {
        return this.channelOk
          ? { available: true }
          : { available: false, code: 'AVATAR_AUDIO_CHANNEL_UNAVAILABLE', reason: 'NO_WEBSOCKET', message: 'The avatar has no audio channel.' }
      },
      async speakAudio(base64, signal) {
        if (this.sendDelay) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, this.sendDelay)
            signal?.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            })
          })
        }
        if (this.sendFails) throw this.sendFails
        this.sent.push(base64)
        if (this.autoPlayMs !== null && !this.hold) {
          const index = this.sent.length
          setTimeout(() => emit('started'), 1)
          setTimeout(() => this.sent.length >= index && emit('ended'), this.autoPlayMs)
        }
      },
      interrupt() {
        if (this.interruptFails) throw new AvatarAudioError('WEBSOCKET_NOT_READY', 'The avatar audio channel is not open.')
        this.interrupts++
      },
      subscribeSpeech(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      ...overrides,
    }
    const emit = (event) => listeners.forEach((l) => l(event))
    return { port, emit, listeners }
  }

  await check('started + ended -> `confirmed`; the avatar was sent the exact Base64 once', async () => {
    const { port, emit } = portRig()
    const playback = new AvatarPlayback(port, FAST)
    playback.attach()
    let sent = 0
    const run = playback.play(audioFor('hi', 500), new AbortController().signal, () => sent++)
    await until(() => sent === 1, 'sent')
    assert.deepEqual(port.sent, ['A(hi)'])
    emit('started')
    emit('ended')
    assert.equal(await run, 'confirmed')
  })

  await check('only `started` reported -> `estimated` (ended by timer); nothing reported -> `unconfirmed`: playback is never claimed without evidence', async () => {
    const a = portRig()
    const playbackA = new AvatarPlayback(a.port, FAST)
    playbackA.attach()
    let sentA = 0
    const runA = playbackA.play(audioFor('a', 20), new AbortController().signal, () => sentA++)
    await until(() => sentA === 1, 'sent')
    a.emit('started')
    assert.equal(await runA, 'estimated')

    const b = portRig()
    const playbackB = new AvatarPlayback(b.port, FAST)
    playbackB.attach()
    assert.equal(await playbackB.play(audioFor('b', 20), new AbortController().signal, () => {}), 'unconfirmed')
  })

  await check('`ended` without a preceding `started`, and events outside a segment, are ignored (no per-utterance IDs exist in the SDK)', async () => {
    const { port, emit } = portRig()
    const playback = new AvatarPlayback(port, FAST)
    playback.attach()
    emit('started')
    emit('ended') // nothing is being awaited
    let sent = 0
    const run = playback.play(audioFor('a', 60), new AbortController().signal, () => sent++)
    await until(() => sent === 1, 'sent')
    emit('ended') // a stale `ended` from earlier speech: no `started` yet
    const t0 = Date.now()
    assert.equal(await run, 'unconfirmed', 'ended only by the duration timer')
    assert.ok(Date.now() - t0 >= 60, 'the stale `ended` did not end the segment early')
  })

  await check('cancelling after the audio was sent asks the avatar to interrupt and rejects with AbortError', async () => {
    const { port } = portRig()
    const playback = new AvatarPlayback(port, FAST)
    playback.attach()
    const controller = new AbortController()
    let sent = 0
    const run = playback.play(audioFor('a', 5_000), controller.signal, () => sent++)
    await until(() => sent === 1, 'sent')
    controller.abort()
    await assert.rejects(run, (e) => e.name === 'AbortError')
    assert.equal(port.interrupts, 1)
  })

  await check('cancelling while the audio is still being handed over: the late audio is interrupted, not played', async () => {
    const { port } = portRig({ sendDelay: 30 })
    const playback = new AvatarPlayback(port, FAST)
    const controller = new AbortController()
    let sent = 0
    const run = playback.play(audioFor('a', 5_000), controller.signal, () => sent++)
    await sleep(5)
    controller.abort()
    await assert.rejects(run, (e) => e.name === 'AbortError')
    assert.equal(sent, 0, 'never reported as sent')
    assert.equal(port.sent.length, 0)
  })

  await check('an avatar that was lost mid-segment rejects with AvatarPlaybackLostError (the abort reason) and still tries to interrupt, quietly', async () => {
    const { port } = portRig({ interruptFails: true })
    const playback = new AvatarPlayback(port, FAST)
    const controller = new AbortController()
    let sent = 0
    const run = playback.play(audioFor('a', 5_000), controller.signal, () => sent++)
    await until(() => sent === 1, 'sent')
    controller.abort(new AvatarPlaybackLostError())
    await assert.rejects(run, (e) => e instanceof AvatarPlaybackLostError)
    assert.equal(port.interrupts, 0, 'the interrupt failed (session gone) and was swallowed')
  })

  await check('send failures reach the caller untouched; channelStatus() reports a structured AVATAR_AUDIO_CHANNEL_UNAVAILABLE', async () => {
    const { port } = portRig({ sendFails: new AvatarAudioError('SEND_FAILED', 'The avatar rejected the audio.') })
    const playback = new AvatarPlayback(port, FAST)
    await assert.rejects(playback.play(audioFor('a'), new AbortController().signal, () => {}), (e) => e.code === 'SEND_FAILED')
    port.channelOk = false
    const status = playback.channelStatus()
    assert.equal(status.available, false)
    assert.equal(status.code, 'AVATAR_AUDIO_CHANNEL_UNAVAILABLE')
    assert.equal(status.reason, 'NO_WEBSOCKET')
  })

  /* ------------------------------------------------------------------------ */
  section('6. Response controller: routing, queue order, interruption, fallback, errors')

  const { SpeechResponseController, AVATAR_CHANNEL_NOTICE, AVATAR_LOST_NOTICE } = await vite.ssrLoadModule('/src/services/speechResponseController.ts')
  const { SpeechGenerationError } = await vite.ssrLoadModule('/src/services/geminiTTS.ts')

  const LIMITS = { maxSegmentChars: 60, minSegmentChars: 10, maxSegments: 8, maxTotalChars: 3_500 }
  /** Each sentence is its own segment under LIMITS. */
  const sentence = (i) => `Segment number ${i} talks about the revenue topic.`
  const reply = (n) => Array.from({ length: n }, (_, i) => sentence(i + 1)).join(' ')

  function rig({ connected = true, ttsMs = 0, durationMs = 40, avatarPlayMs = 15, browser = {}, limits = LIMITS, synthesize, port: portOverrides = {} } = {}) {
    const { port, emit, listeners } = portRig({ autoPlayMs: avatarPlayMs, ...portOverrides })
    const b = browserRig({ playMs: 15, ...browser })
    const state = { connected }
    const synth = { calls: [], signals: [], inFlight: 0, maxInFlight: 0 }
    const counters = { start: 0, end: 0 }
    const stages = []
    const controller = new SpeechResponseController({
      avatar: port,
      isAvatarConnected: () => state.connected,
      browserPlayer: b.player,
      synthesize:
        synthesize ??
        (async (text, signal) => {
          synth.calls.push(text)
          synth.signals.push(signal)
          synth.inFlight++
          synth.maxInFlight = Math.max(synth.maxInFlight, synth.inFlight)
          try {
            if (ttsMs) {
              await new Promise((resolveWait, rejectWait) => {
                const timer = setTimeout(resolveWait, ttsMs)
                signal.addEventListener('abort', () => {
                  clearTimeout(timer)
                  rejectWait(Object.assign(new Error('aborted'), { name: 'AbortError' }))
                })
              })
            }
            return audioFor(text, durationMs)
          } finally {
            synth.inFlight--
          }
        }),
      onSpeakingStart: () => counters.start++,
      onSpeakingEnd: () => counters.end++,
      limits,
      options: { interruptedDisplayMs: 20, avatar: FAST },
    })
    controller.subscribe(() => {
      const stage = controller.getSnapshot().stage
      if (stages.at(-1) !== stage) stages.push(stage)
    })
    controller.attach()
    const snap = () => controller.getSnapshot()
    const browserTexts = async () => {
      const texts = []
      for (const element of b.state.elements) {
        if (element.playCalls === 0) continue
        const url = [...b.state.urls.keys()][b.state.elements.indexOf(element)]
        texts.push(await blobText(b.state.urls.get(url)))
      }
      return texts
    }
    return { controller, port, emit, listeners, browser: b, state, synth, counters, stages, snap, browserTexts }
  }
  const avatarTexts = (r) => r.port.sent.map((s) => s.slice(2, -1))

  await check('short reply through the avatar: ONE TTS request, one send, stages generating_audio -> speaking -> completed, mic paired', async () => {
    const r = rig({ ttsMs: 5 })
    const speaking = r.controller.speak('Hello there, how can I help?', 'm1')
    assert.equal(r.snap().stage, 'generating_audio')
    assert.equal(r.snap().messageId, 'm1')
    assert.equal(r.snap().responseId, 'resp-1')
    await speaking
    assert.equal(r.snap().stage, 'completed')
    assert.equal(r.synth.calls.length, 1)
    assert.deepEqual(avatarTexts(r), ['Hello there, how can I help?'])
    assert.deepEqual(r.stages, ['generating_audio', 'speaking', 'completed'])
    assert.deepEqual([r.counters.start, r.counters.end], [1, 1])
    assert.equal(r.snap().error, null)
    assert.equal(r.snap().notice, null)
    assert.equal((await r.browserTexts()).length, 0, 'nothing played in the browser')
  })

  await check('markdown is stripped before speaking; the controller never changes chat text (it only receives a copy)', async () => {
    const r = rig()
    await r.controller.speak('**Revenue** is `up` today.', 'm1')
    assert.deepEqual(r.synth.calls, ['Revenue is up today.'])
  })

  await check('empty replies produce no request, no audio and no state change', async () => {
    const r = rig()
    for (const text of ['', '   ', '\n', '***']) await r.controller.speak(text, 'm')
    assert.equal(r.synth.calls.length, 0)
    assert.deepEqual(r.stages, [])
  })

  await check('long reply: one TTS request per segment, spoken strictly one after another (a segment is sent only after the previous one ended)', async () => {
    const r = rig({ avatarPlayMs: 25 })
    const order = []
    const origSpeak = r.port.speakAudio.bind(r.port)
    r.port.speakAudio = async (b, s) => {
      order.push(`send:${b.slice(2, 22)}`)
      await origSpeak(b, s)
    }
    r.controller.subscribe(() => undefined)
    // track "ended" emissions in order with the sends
    r.listeners.add((event) => order.push(event))
    await r.controller.speak(reply(4), 'm1')
    assert.equal(r.snap().stage, 'completed')
    assert.equal(r.synth.calls.length, 4)
    assert.deepEqual(avatarTexts(r), [1, 2, 3, 4].map(sentence))
    // send, started, ended, send, ...: never two sends without an `ended` in between
    const sendsBetween = []
    let pending = 0
    for (const item of order) {
      if (item.startsWith('send:')) {
        pending++
        sendsBetween.push(pending)
      } else if (item === 'ended') pending--
    }
    assert.ok(sendsBetween.every((n) => n === 1), `overlapping sends: ${sendsBetween}`)
    assert.deepEqual([r.counters.start, r.counters.end], [1, 1], 'the mic is paused once for the whole response')
    assert.equal(r.snap().segmentCount, 4)
  })

  await check('prefetch is bounded: at most one TTS request is in flight and never more than one segment ahead', async () => {
    const r = rig({ ttsMs: 8, avatarPlayMs: 30 })
    await r.controller.speak(reply(5), 'm1')
    assert.equal(r.synth.calls.length, 5)
    assert.ok(r.synth.maxInFlight <= 2, `in flight: ${r.synth.maxInFlight}`)
  })

  await check('avatar disconnected (normal): the SAME Gemini audio plays in the browser; no error, no notice, no avatar send', async () => {
    const r = rig({ connected: false })
    await r.controller.speak(reply(2), 'm1')
    assert.equal(r.snap().stage, 'completed')
    assert.equal(r.snap().error, null)
    assert.equal(r.snap().notice, null, 'avatar off is a normal situation, not something to announce')
    assert.equal(r.port.sent.length, 0)
    assert.deepEqual(await r.browserTexts(), [sentence(1), sentence(2)])
    assert.equal(r.synth.calls.length, 2, 'one TTS request per segment: no second TTS for the fallback')
    assert.equal(r.browser.state.revoked.length, 2, 'every Blob URL released')
    assert.equal(r.stages.includes('error'), false)
  })

  await check('connected but the audio channel is unavailable: browser fallback with a notice (not an error); the avatar is never sent audio blindly', async () => {
    const r = rig({ port: { channelOk: false } })
    await r.controller.speak('One short reply for the browser.', 'm1')
    assert.equal(r.snap().stage, 'completed')
    assert.equal(r.snap().notice, AVATAR_CHANNEL_NOTICE)
    assert.equal(r.snap().error, null)
    assert.equal(r.port.sent.length, 0)
    assert.deepEqual(await r.browserTexts(), ['One short reply for the browser.'])
    assert.ok(logged.some((l) => l.includes('audio channel is unavailable') && l.includes('NO_WEBSOCKET')), 'the cause is logged')
  })

  await check('the channel check passes but the send fails (socket closed in between): same audio goes to the browser, once; rest of the response follows', async () => {
    const r = rig({ port: { sendFails: new AvatarAudioError('WEBSOCKET_NOT_READY', "The avatar's audio channel is not open (closed).") } })
    await r.controller.speak(reply(3), 'm1')
    assert.equal(r.snap().stage, 'completed')
    assert.equal(r.port.sent.length, 0)
    assert.deepEqual(await r.browserTexts(), [1, 2, 3].map(sentence))
    assert.equal(r.synth.calls.length, 3, 'no extra TTS request for the fallback')
    assert.equal(r.snap().notice, AVATAR_CHANNEL_NOTICE)
  })

  await check('stop() during TTS generation: the request is aborted, nothing is sent or played, a late result changes nothing', async () => {
    const r = rig({ ttsMs: 40 })
    const speaking = r.controller.speak(reply(3), 'm1')
    await sleep(5)
    r.controller.stop()
    assert.equal(r.snap().stage, 'interrupted')
    assert.equal(r.synth.signals[0].aborted, true)
    await speaking
    await sleep(60)
    assert.equal(r.port.sent.length, 0)
    assert.equal(r.synth.calls.length, 1, 'the next segments were never requested')
    assert.equal(r.counters.end, 1)
    await until(() => r.snap().stage === 'idle', 'interrupted -> idle')
    assert.deepEqual(r.stages, ['generating_audio', 'interrupted', 'idle'])
  })

  await check('stop() while the audio is being handed to the avatar: it is interrupted and never reported as playing', async () => {
    const r = rig({ port: { sendDelay: 30 } })
    const speaking = r.controller.speak('A single sentence to say now.', 'm1')
    await sleep(10)
    r.controller.stop()
    await speaking
    assert.equal(r.port.sent.length, 0)
    assert.equal(r.snap().stage === 'interrupted' || r.snap().stage === 'idle', true)
    assert.notEqual(r.snap().stage, 'speaking')
    assert.equal(r.counters.end, 1)
  })

  await check('stop() while the avatar speaks: interrupt() once, pending segments cleared and never synthesized or sent, a late `ended` is ignored', async () => {
    const r = rig({ port: { hold: true }, ttsMs: 2 })
    const speaking = r.controller.speak(reply(4), 'm1')
    await until(() => r.port.sent.length === 1, 'first segment sent')
    r.emit('started')
    assert.equal(r.snap().stage, 'speaking')
    assert.equal(r.snap().target, 'avatar')
    r.controller.stop()
    assert.equal(r.snap().stage, 'interrupted')
    assert.equal(r.port.interrupts, 1)
    await speaking
    r.emit('ended') // late event from the interrupted speech
    await sleep(30)
    assert.equal(r.port.sent.length, 1, 'no further segment was sent')
    assert.ok(r.synth.calls.length <= 2, 'at most the one-ahead prefetch was requested')
    assert.equal(r.counters.end, 1)
    assert.notEqual(r.snap().stage, 'completed')
  })

  await check('a new response during playback interrupts the old one first; stale events and results never touch the new one', async () => {
    const r = rig({ port: { hold: true }, ttsMs: 2 })
    const first = r.controller.speak(reply(4), 'm1')
    await until(() => r.port.sent.length === 1, 'first sent')
    r.emit('started')
    r.port.hold = false
    const second = r.controller.speak('Brand new answer for the second question.', 'm2')
    assert.equal(r.port.interrupts, 1, 'the old response was interrupted before the new one started')
    assert.equal(r.snap().responseId, 'resp-2')
    assert.equal(r.snap().messageId, 'm2')
    await Promise.all([first, second])
    assert.equal(r.snap().stage, 'completed')
    assert.deepEqual(avatarTexts(r).slice(1), ['Brand new answer for the second question.'])
    assert.equal(avatarTexts(r).filter((t) => t.startsWith('Segment number 2')).length, 0, 'the old response sent nothing more')
    assert.equal(r.counters.start, 1, 'the mic stays paused across the replacement')
    assert.equal(r.counters.end, 1)
  })

  await check('a new response during TTS generation of the old one: the old request is aborted and its result discarded', async () => {
    const r = rig({ ttsMs: 30 })
    const first = r.controller.speak(reply(2), 'm1')
    await sleep(5)
    const second = r.controller.speak('Replacement answer with enough words.', 'm2')
    assert.equal(r.synth.signals[0].aborted, true)
    await Promise.all([first, second])
    assert.deepEqual(avatarTexts(r), ['Replacement answer with enough words.'])
    assert.equal(r.snap().messageId, 'm2')
  })

  await check('after an interruption a new response starts cleanly', async () => {
    const r = rig({ port: { hold: true } })
    const first = r.controller.speak(reply(3), 'm1')
    await until(() => r.port.sent.length === 1, 'sent')
    r.controller.stop()
    await first
    r.port.hold = false
    await r.controller.speak('A fresh start after the interruption.', 'm2')
    assert.equal(r.snap().stage, 'completed')
    assert.equal(avatarTexts(r).at(-1), 'A fresh start after the interruption.')
    assert.deepEqual([r.counters.start, r.counters.end], [2, 2])
  })

  await check('avatar disconnects mid-playback: the avatar is interrupted, the rest (and the cut segment) finish in the browser; completed segments are not replayed; nothing plays on both', async () => {
    const r = rig({ port: { hold: true }, ttsMs: 2, durationMs: 40 })
    const speaking = r.controller.speak(reply(3), 'm1')
    await until(() => r.port.sent.length === 1, 'segment 1 sent')
    r.emit('started')
    r.emit('ended') // segment 1 completed on the avatar
    await until(() => r.port.sent.length === 2, 'segment 2 sent to the avatar')
    r.emit('started')
    r.state.connected = false // the session ended
    r.controller.avatarDisconnected()
    assert.equal(r.snap().notice, AVATAR_LOST_NOTICE)
    await speaking
    assert.equal(r.snap().stage, 'completed')
    assert.deepEqual(avatarTexts(r), [sentence(1), sentence(2)], 'the avatar received only what it was sent before it was lost')
    assert.deepEqual(await r.browserTexts(), [sentence(2), sentence(3)], 'segment 1 (completed) was not replayed; the cut segment 2 and segment 3 were')
    assert.equal(r.synth.calls.length, 3, 'no segment was synthesized twice')
    assert.equal(r.browser.state.revoked.length, 2)
  })

  await check('avatar disconnects while the next segment is still being generated: it simply goes to the browser, nothing is aborted', async () => {
    const r = rig({ ttsMs: 40, port: { hold: true } })
    const speaking = r.controller.speak(reply(2), 'm1')
    await until(() => r.port.sent.length === 1, 'segment 1 sent')
    r.emit('started')
    r.emit('ended') // segment 1 is finished; segment 2 is still being generated
    await sleep(2)
    assert.equal(r.snap().segmentNumber, 2, 'now waiting for segment 2 (still generating)')
    r.state.connected = false
    r.controller.avatarDisconnected()
    await speaking
    assert.equal(r.snap().stage, 'completed')
    assert.deepEqual(await r.browserTexts(), [sentence(2)])
    assert.equal(r.synth.calls.length, 2)
  })

  await check('avatarDisconnected() when nothing is active does nothing', async () => {
    const r = rig()
    r.controller.avatarDisconnected()
    assert.deepEqual(r.stages, [])
  })

  await check('browser playback failure on one segment: it is skipped, the rest still plays, and the user is told (not an error stage)', async () => {
    const r = rig({ connected: false })
    let calls = 0
    const original = r.browser.state
    Object.defineProperty(original, 'playError', {
      get: () => (++calls === 2 ? 'NotSupportedError' : null),
    })
    await r.controller.speak(reply(3), 'm1')
    assert.equal(r.snap().stage, 'completed')
    assert.match(r.snap().notice, /1 of 3 sections/)
    assert.equal(r.browser.state.revoked.length, 3, 'every URL released, including the failed one')
  })

  await check('two failed segments in a row stop the response with a meaningful error; the rest is not requested', async () => {
    const r = rig({ connected: false, browser: { playError: 'NotSupportedError' } })
    await r.controller.speak(reply(5), 'm1')
    assert.equal(r.snap().stage, 'error')
    assert.match(r.snap().error, /could not play/i)
    assert.ok(r.synth.calls.length <= 4)
    assert.equal(r.counters.end, 1)
  })

  await check('browser autoplay blocked: a clear error telling the user what to do; no retry loop', async () => {
    const r = rig({ connected: false, browser: { playError: 'NotAllowedError' } })
    await r.controller.speak(reply(3), 'm1')
    assert.equal(r.snap().stage, 'error')
    assert.match(r.snap().error, /blocked/i)
    assert.equal(r.browser.state.elements.length <= 2, true, 'no repeated attempts')
    assert.equal(r.browser.state.revoked.length, r.browser.state.created)
  })

  await check('one TTS failure (non-fatal) skips that segment only; later segments are unaffected', async () => {
    let n = 0
    const r = rig({
      synthesize: async (text) => {
        n++
        if (n === 2) throw new SpeechGenerationError('TTS_UPSTREAM_ERROR', 'Gemini text-to-speech failed (HTTP 500).')
        return audioFor(text, 30)
      },
    })
    await r.controller.speak(reply(3), 'm1')
    assert.equal(r.snap().stage, 'completed')
    assert.deepEqual(avatarTexts(r), [sentence(1), sentence(3)])
    assert.match(r.snap().notice, /1 of 3 sections/)
  })

  await check('a failure that repeats for every segment (quota, key, network) stops immediately; all-failed gives an error', async () => {
    let calls = 0
    const quota = rig({
      synthesize: async () => {
        calls++
        throw new SpeechGenerationError('TTS_QUOTA_EXCEEDED', 'The Gemini text-to-speech quota or rate limit was reached. Please try again later.')
      },
    })
    await quota.controller.speak(reply(5), 'm1')
    assert.equal(quota.snap().stage, 'error')
    assert.match(quota.snap().error, /quota/i)
    assert.ok(calls <= 2, `kept requesting after a fatal error (${calls})`)

    const allFail = rig({
      synthesize: async () => {
        throw new SpeechGenerationError('TTS_EMPTY_AUDIO', 'Gemini returned no audio for this text.')
      },
    })
    await allFail.controller.speak(reply(2), 'm1')
    assert.equal(allFail.snap().stage, 'error')
    assert.match(allFail.snap().error, /no audio/i)
  })

  await check('an oversized audio answer (AUDIO_TOO_LARGE) fails only its own segment, with its message', async () => {
    let n = 0
    const r = rig({
      synthesize: async (text) => {
        n++
        if (n === 1) {
          const { AudioProcessingError: E } = audioMod
          throw new E('AUDIO_TOO_LARGE', 'The speech audio is too large (90 s; the limit is 62 s).')
        }
        return audioFor(text, 30)
      },
    })
    await r.controller.speak(reply(2), 'm1')
    assert.equal(r.snap().stage, 'completed')
    assert.deepEqual(avatarTexts(r), [sentence(2)])
  })

  await check('limits: a reply over maxSegments speaks the allowed part and says so; the rest is never silently dropped', async () => {
    const r = rig({ limits: { ...LIMITS, maxSegments: 3 } })
    await r.controller.speak(reply(6), 'm1')
    assert.equal(r.synth.calls.length, 3)
    assert.equal(r.snap().stage, 'completed')
    assert.match(r.snap().notice, /3 of 6 sections/)
    assert.match(r.snap().notice, /full text is in the chat/i)
  })

  await check('never stuck: with no avatar events at all the response still completes by itself (completion `unconfirmed`)', async () => {
    const r = rig({ port: { autoPlayMs: null }, durationMs: 20 })
    await r.controller.speak('Nothing will ever be reported for this.', 'm1')
    assert.equal(r.snap().stage, 'completed')
    assert.equal(r.counters.end, 1)
  })

  await check('dismissing: clearError() clears an error / notice and returns to idle', async () => {
    const r = rig({ connected: false, browser: { playError: 'NotAllowedError' } })
    await r.controller.speak('One sentence here.', 'm1')
    assert.equal(r.snap().stage, 'error')
    r.controller.clearError()
    assert.equal(r.snap().stage, 'idle')
    assert.equal(r.snap().error, null)
  })

  await check('dispose(): aborts requests, stops browser audio, releases URLs; later results change nothing; the controller can be used again', async () => {
    const r = rig({ ttsMs: 30, connected: false })
    const speaking = r.controller.speak(reply(2), 'm1')
    await sleep(5)
    let notifications = 0
    r.controller.subscribe(() => notifications++)
    r.controller.dispose()
    await speaking
    await sleep(50)
    assert.equal(r.synth.signals[0].aborted, true)
    assert.equal(notifications, 0, 'no state update after dispose (e.g. after unmount)')
    assert.equal(r.browser.state.elements.length, 0)
    r.controller.dispose() // twice is fine
    await r.controller.speak('Used again after dispose.', 'm2')
    assert.equal(r.snap().stage, 'completed')
  })

  await check('dispose() during browser playback releases the Blob URL and stops the audio', async () => {
    const r = rig({ connected: false, browser: { hold: true } })
    const speaking = r.controller.speak('Playing in the browser now.', 'm1')
    await until(() => r.browser.state.elements[0]?.playCalls === 1, 'browser playing')
    r.controller.dispose()
    await speaking
    assert.equal(r.browser.state.elements[0].paused, true)
    assert.equal(r.browser.state.revoked.length, 1)
  })

  await check('the avatar listener is released on detach (Strict Mode safe) and nothing is logged with a secret', async () => {
    const r = rig()
    assert.equal(r.listeners.size, 1)
    const again = rig()
    again.controller.attach()()
    assert.equal(again.listeners.size, 1)
    for (const line of logged) assert.ok(!/SECRET|sk-|AIza|token=/.test(line), line)
  })

  /* ------------------------------------------------------------------------ */
  section('7. Avatar session lifecycle (fake SDK session; no network)')

  const sdk = await import('@heygen/liveavatar-web-sdk')
  const { SessionState } = sdk
  const service = await vite.ssrLoadModule('/src/services/liveAvatarService.ts')
  const { AvatarController } = await vite.ssrLoadModule('/src/services/liveAvatarController.ts')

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
      this.stops = 0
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
      this.stops++
      this.state = SessionState.DISCONNECTED
    }
    attach(element) {
      element.srcObject = 'stream'
    }
    repeatAudio(audio) {
      this.repeated.push(audio)
      return 'event-id'
    }
    interrupt() {
      this.interrupts++
    }
  }
  const fakeLoadSdk = async () => ({ ...sdk, LiveAvatarSession: FakeSession })
  const makeVideo = () => ({
    srcObject: null,
    paused: true,
    muted: true,
    pause() {
      this.paused = true
    },
    async play() {
      this.paused = false
    },
  })
  let tokenRequests = 0
  const makeController = () =>
    new AvatarController({
      createSession: () => new service.AvatarSession({ loadSdk: fakeLoadSdk }),
      requestSessionToken: async () => ({ sessionId: `00000000-0000-4000-8000-00000000000${++tokenRequests}`, sessionToken: 'fake-token' }),
    })
  const resetSessions = () => {
    sessions.length = 0
    behavior = {}
  }

  await check('connect: the audio channel is checked once at CONNECTED and exposed as `available`; speaking reuses the single session', async () => {
    resetSessions()
    const controller = makeController()
    assert.equal(controller.getSnapshot().audioChannel, 'unknown')
    assert.equal(controller.getAudioChannelStatus().available, false)
    await controller.start(makeVideo())
    assert.equal(controller.getSnapshot().status, 'CONNECTED')
    assert.equal(controller.getSnapshot().audioChannel, 'available')
    assert.deepEqual(controller.getAudioChannelStatus(), { available: true })
    await sleep(520)
    await controller.speakAudio(b64(tone(240)))
    await controller.speakAudio(b64(tone(240)))
    assert.equal(sessions.length, 1, 'no new session per response')
    assert.equal(sessions[0].repeated.length, 2)
    await controller.stop()
  })

  await check('connected without a WebSocket: audioChannel `unavailable`, a structured AVATAR_AUDIO_CHANNEL_UNAVAILABLE status, nothing sent', async () => {
    resetSessions()
    behavior = { socket: null }
    const controller = makeController()
    await controller.start(makeVideo())
    assert.equal(controller.getSnapshot().status, 'CONNECTED')
    assert.equal(controller.getSnapshot().audioChannel, 'unavailable')
    const status = controller.getAudioChannelStatus()
    assert.equal(status.available, false)
    assert.equal(status.code, 'AVATAR_AUDIO_CHANNEL_UNAVAILABLE')
    assert.equal(status.reason, 'NO_WEBSOCKET')
    await sleep(520)
    await assert.rejects(controller.speakAudio(b64(tone(240))), (e) => e.code === 'NO_WEBSOCKET')
    assert.equal(sessions[0].repeated.length, 0)
    await controller.stop()
  })

  await check('the socket closing later is reported by the live status check (reason WEBSOCKET_NOT_READY) without sending anything', async () => {
    resetSessions()
    const controller = makeController()
    await controller.start(makeVideo())
    sessions[0]._sessionEventSocket = { readyState: 3 }
    const status = controller.getAudioChannelStatus()
    assert.equal(status.available, false)
    assert.equal(status.reason, 'WEBSOCKET_NOT_READY')
    assert.equal(sessions[0].repeated.length, 0)
    await controller.stop()
  })

  await check('repeated start() while connecting/connected creates no duplicate session', async () => {
    resetSessions()
    const controller = makeController()
    const video = makeVideo()
    const first = controller.start(video)
    void controller.start(video)
    void controller.start(video)
    await first
    await controller.start(video)
    assert.equal(sessions.length, 1)
    assert.equal(tokenRequests >= 1, true)
    await controller.stop()
  })

  await check('stop(): the session is stopped once, status returns to IDLE and the audio channel resets; start() again makes ONE new session (reconnect)', async () => {
    resetSessions()
    const controller = makeController()
    await controller.start(makeVideo())
    await controller.stop()
    assert.equal(sessions[0].stops, 1)
    assert.equal(controller.getSnapshot().status, 'IDLE')
    assert.equal(controller.getSnapshot().audioChannel, 'unknown')
    await controller.start(makeVideo())
    assert.equal(controller.getSnapshot().status, 'CONNECTED')
    assert.equal(controller.getSnapshot().audioChannel, 'available')
    assert.equal(sessions.length, 2, 'exactly one new session for the reconnect')
    await controller.stop()
  })

  await check('session ended by the avatar side (Sandbox expiry / connection lost): status leaves CONNECTED with a notice, channel resets, and a reconnect works', async () => {
    resetSessions()
    const controller = makeController()
    const seen = []
    controller.subscribe(() => seen.push(controller.getSnapshot().status))
    await controller.start(makeVideo())
    sessions[0].emit(sdk.SessionEvent.SESSION_DISCONNECTED, 'SESSION_TIMEOUT')
    await until(() => controller.getSnapshot().status === 'IDLE', 'back to IDLE')
    assert.ok(seen.includes('DISCONNECTING'), 'passes through DISCONNECTING (which makes the voice fall back to the browser)')
    assert.ok(controller.getSnapshot().notice)
    assert.equal(controller.getSnapshot().audioChannel, 'unknown')
    assert.equal(controller.getAudioChannelStatus().available, false)
    await controller.start(makeVideo())
    assert.equal(controller.getSnapshot().status, 'CONNECTED')
    assert.equal(sessions.length, 2)
    await controller.stop()
  })

  await check('speech events from a previous (ended) session are not delivered after a reconnect', async () => {
    resetSessions()
    const controller = makeController()
    const heard = []
    controller.subscribeSpeech((e) => heard.push(e))
    await controller.start(makeVideo())
    const old = sessions[0]
    await controller.stop()
    await controller.start(makeVideo())
    old.emit(sdk.AgentEventsEnum.AVATAR_SPEAK_STARTED, {})
    assert.deepEqual(heard, [], 'stale session events are dropped')
    sessions[1].emit(sdk.AgentEventsEnum.AVATAR_SPEAK_STARTED, {})
    assert.deepEqual(heard, ['started'])
    await controller.stop()
  })

  await check('the audio-channel snapshot change is delivered to subscribers (UI), and unmount-style unsubscribe stops notifications', async () => {
    resetSessions()
    const controller = makeController()
    let n = 0
    const unsubscribe = controller.subscribe(() => n++)
    await controller.start(makeVideo())
    assert.ok(n >= 2)
    unsubscribe()
    const before = n
    await controller.stop()
    assert.equal(n, before)
  })

  /* ------------------------------------------------------------------------ */
  section('8. Wiring and cleanup (static checks)')

  const read = (p) => readFileSync(resolve(root, p), 'utf8')
  const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
  const walk = (dir) =>
    readdirSync(resolve(root, dir)).flatMap((name) => {
      const full = join(dir, name)
      return statSync(resolve(root, full)).isDirectory() ? walk(full) : [full]
    })

  await check('the obsolete browser speech-synthesis service and hook are gone; Web Speech API recognition (STT) is untouched', async () => {
    assert.equal(existsSync(resolve(root, 'src/services/speechSynthesisService.ts')), false)
    assert.equal(existsSync(resolve(root, 'src/hooks/useSpeechSynthesis.ts')), false)
    assert.equal(existsSync(resolve(root, 'src/services/avatarSpeechController.ts')), false)
    assert.equal(existsSync(resolve(root, 'src/hooks/useSpeechRecognition.ts')), true)
    const stt = strip(read('src/hooks/useSpeechRecognition.ts'))
    assert.match(stt, /SpeechRecognition/)
    for (const file of walk('src').filter((f) => /\.(ts|tsx)$/.test(f) && f.replace(/\\/g, '/') !== 'src/services/webSpeechService.ts')) {
      const code = strip(read(file))
      assert.ok(!/speechSynthesis|SpeechSynthesisUtterance|speechSynthesisService|useSpeechSynthesis|avatarSpeechController/.test(code), file)
    }
  })

  await check('no custom WebSocket, no undocumented LiveAvatar commands, no keep-alive/heartbeat additions, SDK pinned, node_modules untouched by code', async () => {
    for (const file of ['src', 'api', 'server'].flatMap(walk).filter((f) => /\.(ts|tsx)$/.test(f))) {
      const code = strip(read(file))
      assert.ok(!/new WebSocket|WebSocket\(/.test(code), `${file}: WebSocket`)
      assert.ok(!/agent\.speak|agent\.interrupt|speak_end\b/.test(code), `${file}: wire frame`)
      assert.ok(!/keep_alive|heartbeat|keepAlive\(/i.test(code), `${file}: heartbeat / keep-alive`)
    }
    const pkg = JSON.parse(read('package.json'))
    // npm's caret on a 0.0.x version allows only that exact patch, so "^0.0.20" can resolve to nothing but 0.0.20.
    assert.match(pkg.dependencies['@heygen/liveavatar-web-sdk'], /^\^?0\.0\.20$/)
    assert.equal(JSON.parse(read('node_modules/@heygen/liveavatar-web-sdk/package.json')).version, '0.0.20', 'installed SDK version')
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@google/genai', '@heygen/liveavatar-web-sdk', '@tailwindcss/vite', 'lucide-react', 'papaparse', 'react', 'react-dom', 'tailwindcss'], 'no new dependencies')
  })

  await check('secrets: no keys or tokens in the new voice files or in anything logged by them', async () => {
    for (const file of ['src/services/speechResponseController.ts', 'src/services/avatarPlayback.ts', 'src/services/browserAudioPlayer.ts', 'src/services/audioQueue.ts', 'src/utils/textSegmenter.ts', 'src/hooks/useAvatarSpeech.ts']) {
      const code = strip(read(file))
      assert.ok(!/API_KEY|apiKey|import\.meta\.env|process\.env|sessionToken|session_token|AIza/.test(code), file)
    }
  })

  await check('the avatar session stays single: Dashboard owns one useLiveAvatar() and the hook only reacts to CONNECTED -> not CONNECTED', async () => {
    const dashboard = strip(read('src/pages/Dashboard.tsx'))
    assert.equal((dashboard.match(/useLiveAvatar\(\)/g) || []).length, 1)
    const hook = strip(read('src/hooks/useAvatarSpeech.ts'))
    assert.match(hook, /previousStatus\.current === 'CONNECTED' && avatarStatus !== 'CONNECTED'/)
  })

  await check('chat text, guardrails, history and STT wiring in the Dashboard are preserved', async () => {
    const dashboard = strip(read('src/pages/Dashboard.tsx'))
    assert.equal((dashboard.match(/runGuardedConversation\(/g) || []).length, 1)
    assert.match(dashboard, /appendMessage\(newAssistantMessage\)\s*\n\s*if \(isSpeakableAssistantResponse\(content\)\) \{\s*\n\s*void speak\(content, newAssistantMessage\.id\)/)
    assert.match(dashboard, /onFinalTranscript: handleSend/)
    assert.match(dashboard, /isProcessing: isThinking \|\| isSpeaking/)
    assert.match(dashboard, /voiceStage: VoiceStage = isThinking \? 'generating_response' : speechStage/)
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
