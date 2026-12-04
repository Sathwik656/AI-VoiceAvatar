/**
 * Offline verification of Phase 2E: voice response latency optimizations,
 * lead-segment fast-start, non-premature speaking stage transitions, audio
 * processor fast-path parity, and dev-only performance tracing.
 *
 * NO external API is contacted, no live Gemini/LiveAvatar requests are made,
 * and no real audio is played.
 *
 *   node scripts/verify-voice-latency.mjs
 */

import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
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
async function until(fn, what, timeoutMs = 2_000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for: ${what}`)
    await sleep(2)
  }
}

function tone(samples, rate = 24_000) {
  const bytes = new Uint8Array(samples * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples; i++) view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12_000), true)
  return bytes
}
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

const vite = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  server: { middlewareMode: true },
  optimizeDeps: { noDiscovery: true },
})

const debugLogs = []
const realDebug = console.debug
const realInfo = console.info
const realWarn = console.warn
console.debug = (...args) => debugLogs.push(args.join(' '))
console.info = () => {}
console.warn = () => {}

try {
  /* ------------------------------------------------------------------------ */
  section('1. Segmentation: short replies avoid segmentation; long replies fast-start Segment 0')

  const { segmentText, DEFAULT_SEGMENT_LIMITS } = await vite.ssrLoadModule('/src/utils/textSegmenter.ts')

  await check('short replies (<= 220 chars) stay in ONE segment with zero split overhead', async () => {
    const shortReply = 'Total revenue in 2025 was $4.2M. Air India led at $1.8M. IndiGo followed at $1.4M.'
    assert.ok(shortReply.length <= DEFAULT_SEGMENT_LIMITS.fastSingleSegmentChars)
    const result = segmentText(shortReply)
    assert.deepEqual(result.segments, [shortReply])
    assert.equal(result.omittedSegments, 0)
  })

  await check('a single long sentence within maxSegmentChars stays whole in ONE segment', async () => {
    const oneSentence =
      'In 2025, total revenue across all active domestic and international corridors reached $4.2 million, representing a steady 14.5 percent increase over the previous fiscal year across the entire Caelix Analytics carrier network.'
    assert.ok(oneSentence.length > DEFAULT_SEGMENT_LIMITS.fastSingleSegmentChars)
    assert.ok(oneSentence.length <= DEFAULT_SEGMENT_LIMITS.maxSegmentChars)
    const result = segmentText(oneSentence)
    assert.deepEqual(result.segments, [oneSentence])
  })

  await check('multi-sentence replies (> 220 chars) isolate a compact lead segment (<= 180 chars) while packing later segments up to 500 chars', async () => {
    const s1 = 'In 2025, total revenue reached $4.2 million across 14 active airline routes.'
    const s2 = 'Air India led all carriers with $1.8 million in ticket sales across major domestic hubs.'
    const s3 = 'IndiGo followed closely at $1.4 million with strong growth in business class demand.'
    const s4 = 'Vistara contributed the remaining $1.0 million with steady yields throughout the fourth quarter.'
    const full = `${s1} ${s2} ${s3} ${s4}`
    assert.ok(full.length < DEFAULT_SEGMENT_LIMITS.maxSegmentChars, 'fits 500 chars, yet benefits from fast lead segment')
    const result = segmentText(full)
    assert.equal(result.segments.length, 2)
    assert.ok(result.segments[0].length <= DEFAULT_SEGMENT_LIMITS.firstSegmentMaxChars)
    assert.equal(result.segments[0], `${s1} ${s2}`)
    assert.equal(result.segments[1], `${s3} ${s4}`)
    assert.equal(result.segments.join(' '), full)
  })

  /* ------------------------------------------------------------------------ */
  section('2. Audio processor parity (fast-path Base64 & WAV unwrap)')

  const { prepareAvatarAudio, encodeBase64, decodeBase64 } = await vite.ssrLoadModule('/src/utils/audioProcessor.ts')

  await check('compact Base64 fast-path produces exact identical output to whitespace-wrapped Base64', async () => {
    const raw = tone(4_800)
    const compact = b64(raw)
    const wrapped = compact.replace(/(.{64})/g, '$1\n')
    const a = prepareAvatarAudio(compact, 'audio/l16')
    const b = prepareAvatarAudio(wrapped, 'audio/l16')
    assert.equal(a.base64, compact)
    assert.equal(b.base64, compact)
    assert.deepEqual(Array.from(a.pcm), Array.from(b.pcm))
    assert.equal(encodeBase64(raw), compact)
    assert.deepEqual(Array.from(decodeBase64(wrapped)), Array.from(raw))
  })

  /* ------------------------------------------------------------------------ */
  section('3. Stage honesty: Preparing voice vs Speaking + early segment playback')

  const { SpeechResponseController } = await vite.ssrLoadModule('/src/services/speechResponseController.ts')
  const { startVoicePerfTrace, markVoicePerf, getVoicePerfSummary, clearVoicePerfTraces } = await vite.ssrLoadModule(
    '/src/utils/voicePerf.ts'
  )

  await check('does NOT mark stage as speaking merely when repeatAudio() returns; transitions only on avatar.speak_started', async () => {
    clearVoicePerfTraces()
    const listeners = new Set()
    const sent = []
    const stages = []

    const controller = new SpeechResponseController({
      avatar: {
        getAudioChannelStatus: () => ({ available: true }),
        speakAudio: async (base64) => {
          sent.push(base64)
        },
        interrupt: () => {},
        subscribeSpeech: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      isAvatarConnected: () => true,
      synthesize: async (text) => ({
        base64: `B(${text})`,
        pcm: new Uint8Array(480),
        byteLength: 480,
        durationMs: 120,
        source: 'pcm',
      }),
      options: { avatar: { fallbackGraceMs: 40, endGraceMs: 40, startWarningMs: 60_000 } },
    })
    controller.subscribe(() => {
      const stage = controller.getSnapshot().stage
      if (stages.at(-1) !== stage) stages.push(stage)
    })
    controller.attach()

    startVoicePerfTrace('msg-1')
    markVoicePerf('msg-1', 'llmResponseReceived')
    markVoicePerf('msg-1', 'messageDisplayed')

    const run = controller.speak('Revenue increased by 12% in Q4.', 'msg-1')
    await until(() => sent.length === 1, 'audio handed to WebSocket')

    // Transmission returned, but avatar.speak_started has NOT fired yet!
    assert.equal(controller.getSnapshot().stage, 'generating_audio', 'still preparing voice until actual playback starts')
    assert.equal(controller.getSnapshot().target, null)

    // Now simulate LiveAvatar actually starting speech
    listeners.forEach((fn) => fn('started'))
    assert.equal(controller.getSnapshot().stage, 'speaking')
    assert.equal(controller.getSnapshot().target, 'avatar')

    listeners.forEach((fn) => fn('ended'))
    await run

    assert.deepEqual(stages, ['generating_audio', 'speaking', 'completed'])
    const summary = getVoicePerfSummary('msg-1')
    assert.ok(summary !== null)
    assert.ok(summary.txToFirstSpeechMs !== null && summary.txToFirstSpeechMs >= 0)
    assert.ok(summary.displayToFirstSpeechMs !== null && summary.displayToFirstSpeechMs >= 0)
  })

  await check('first segment plays immediately while second segment synthesizes in parallel, and shorter lead segment cuts TTFA', async () => {
    const timeline = []
    const listeners = new Set()
    const synthCalls = []

    const controller = new SpeechResponseController({
      avatar: {
        getAudioChannelStatus: () => ({ available: true }),
        speakAudio: async (base64) => {
          timeline.push(`send:${base64}`)
          setTimeout(() => listeners.forEach((fn) => fn('started')), 2)
          setTimeout(() => listeners.forEach((fn) => fn('ended')), 30)
        },
        interrupt: () => {},
        subscribeSpeech: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      isAvatarConnected: () => true,
      synthesize: async (text) => {
        synthCalls.push(text)
        const idx = synthCalls.length
        timeline.push(`synth-start:${idx}`)
        await sleep(idx === 1 ? 15 : 40)
        timeline.push(`synth-end:${idx}`)
        return {
          base64: `S${idx}`,
          pcm: new Uint8Array(480),
          byteLength: 480,
          durationMs: 40,
          source: 'pcm',
        }
      },
      options: { avatar: { fallbackGraceMs: 40, endGraceMs: 40, startWarningMs: 60_000 } },
    })
    controller.attach()

    const longText =
      'First sentence answers the core question clearly. Second sentence gives the leading airline figure. Third sentence adds regional comparisons across domestic corridors. Fourth sentence summarizes the year-over-year percentage growth.'
    await controller.speak(longText, 'msg-long')

    assert.equal(synthCalls.length, 2)
    assert.ok(timeline.indexOf('send:S1') < timeline.indexOf('synth-end:2'), 'segment 1 starts playing BEFORE segment 2 finishes synthesizing')
    assert.ok(timeline.indexOf('synth-start:2') < timeline.indexOf('send:S2'), 'segment 2 begins prefetching before segment 1 ends')
  })

  await check('rapid consecutive messages cancel old TTS and never emit stale speaking state', async () => {
    const listeners = new Set()
    const sent = []
    let abortedFirst = false

    const controller = new SpeechResponseController({
      avatar: {
        getAudioChannelStatus: () => ({ available: true }),
        speakAudio: async (base64) => {
          sent.push(base64)
          setTimeout(() => listeners.forEach((fn) => fn('started')), 2)
          setTimeout(() => listeners.forEach((fn) => fn('ended')), 15)
        },
        interrupt: () => {},
        subscribeSpeech: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      isAvatarConnected: () => true,
      synthesize: async (text, signal) => {
        const isFirst = text.includes('First')
        await new Promise((resolvePromise, rejectPromise) => {
          const timer = setTimeout(resolvePromise, isFirst ? 50 : 5)
          signal.addEventListener('abort', () => {
            clearTimeout(timer)
            if (isFirst) abortedFirst = true
            rejectPromise(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
        })
        return {
          base64: isFirst ? 'OLD' : 'NEW',
          pcm: new Uint8Array(480),
          byteLength: 480,
          durationMs: 30,
          source: 'pcm',
        }
      },
      options: { avatar: { fallbackGraceMs: 40, endGraceMs: 40, startWarningMs: 60_000 } },
    })
    controller.attach()

    const first = controller.speak('First question answer that is superseded.', 'msg-old')
    await sleep(5)
    const second = controller.speak('Second question answer.', 'msg-new')
    await Promise.all([first, second])

    assert.equal(abortedFirst, true)
    assert.deepEqual(sent, ['NEW'])
    assert.equal(controller.getSnapshot().messageId, 'msg-new')
    assert.equal(controller.getSnapshot().stage, 'completed')
  })

  /* ------------------------------------------------------------------------ */
  section('4. Diagnostics and network safety')

  await check('perf diagnostics never log user text or secrets and never call external URLs', async () => {
    for (const line of debugLogs) {
      assert.ok(!/AIza|sk-|token=|Revenue|First question/.test(line), `unexpected data in perf log: ${line}`)
    }
    assert.deepEqual(blockedRequests, [])
  })
} finally {
  console.debug = realDebug
  console.info = realInfo
  console.warn = realWarn
  await vite.close()
  globalThis.fetch = realFetch
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) {
  console.log(`\nFailures:\n${failures.map((f) => ` - ${f}`).join('\n')}`)
  process.exit(1)
}
