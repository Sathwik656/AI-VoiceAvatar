/**
 * Offline verification of Phase 2D: voice output switching (Gemini TTS or the
 * browser's Web Speech API).
 *
 * Nothing is spoken, no Gemini or LiveAvatar request is made, and no microphone is
 * used. The browser's speech synthesis is replaced by fakes, storage is a fake, and
 * a guard blocks any request to a non-local address.
 *
 *   npm run verify:voice-output
 *
 * What this proves: provider persistence and defaults, voice selection, the speech
 * controller's rules (exact text, one utterance at a time, stale events ignored,
 * cancellation, errors, watchdog, microphone pause pairing), the real port's wiring
 * to `SpeechSynthesisUtterance`, routing between providers, and that the Gemini TTS
 * files are byte-for-byte unchanged. What it CANNOT prove: that a real browser
 * speaks, which voices exist, or how the switch feels. Those need the manual tests.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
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

/* ----------------------------------- fakes ---------------------------------- */

/** A speech port that records what would have been spoken and lets the test fire browser events. */
function fakePort({ supported = true, voices = [{ name: 'Google US English', lang: 'en-US' }], speakThrows = false } = {}) {
  return {
    isSupported: supported,
    voiceList: voices,
    sent: [],
    cancels: 0,
    voices() {
      return this.voiceList
    },
    speak(spec) {
      if (speakThrows) throw new Error('the browser refused')
      this.sent.push(spec)
    },
    cancel() {
      this.cancels++
    },
    start(index = this.sent.length - 1) {
      this.sent[index].onStart()
    },
    end(index = this.sent.length - 1) {
      this.sent[index].onEnd()
    },
    fail(code, index = this.sent.length - 1) {
      this.sent[index].onError(code)
    },
  }
}

class FakeUtterance {
  constructor(text) {
    this.text = text
    this.lang = ''
    this.rate = 0
    this.pitch = 0
    this.volume = 0
    this.voice = null
    this.onstart = null
    this.onend = null
    this.onerror = null
  }
}

function fakeSynth(voices = []) {
  return {
    spoken: [],
    cancels: 0,
    voiceList: voices,
    speak(utterance) {
      this.spoken.push(utterance)
    },
    cancel() {
      this.cancels++
    },
    getVoices() {
      return this.voiceList
    },
  }
}

const { WebSpeechController, WEB_SPEECH_UNSUPPORTED_MESSAGE, describeWebSpeechError } = await vite.ssrLoadModule('/src/services/webSpeechController.ts')
const { createBrowserSpeechPort, pickVoice, isLikelyFemaleVoice, isWebSpeechSupported, WEB_SPEECH_DEFAULTS } = await vite.ssrLoadModule('/src/services/webSpeechService.ts')
const { readStoredVoiceProvider, storeVoiceProvider, otherVoiceProvider, isVoiceProvider, DEFAULT_VOICE_PROVIDER, VOICE_PROVIDER_STORAGE_KEY } = await vite.ssrLoadModule('/src/services/voiceProvider.ts')
const { toBrowserSource, selectVoiceView } = await vite.ssrLoadModule('/src/services/voiceRouting.ts')

const GENERIC = describeWebSpeechError('something-unknown')

function rig(options = {}) {
  const port = fakePort(options.port)
  const log = { start: 0, end: 0 }
  const stages = []
  const controller = new WebSpeechController({
    port,
    onSpeakingStart: () => log.start++,
    onSpeakingEnd: () => log.end++,
    interruptedDisplayMs: 15,
    watchdogMs: options.watchdogMs ?? (() => 60_000),
  })
  controller.subscribe(() => {
    const stage = controller.getSnapshot().stage
    if (stages.at(-1) !== stage) stages.push(stage)
  })
  return { controller, port, log, stages, snap: () => controller.getSnapshot() }
}

try {
  /* ------------------------------------------------------------------------ */
  section('1. Provider state and persistence')

  await check('the default provider is Gemini TTS, and the storage key is stable', async () => {
    assert.equal(DEFAULT_VOICE_PROVIDER, 'gemini')
    assert.equal(VOICE_PROVIDER_STORAGE_KEY, 'aria-voice-provider')
    assert.equal(readStoredVoiceProvider(null), 'gemini', 'no storage available -> default')
  })

  await check('a saved valid provider is read back after a reload (round trip through storage)', async () => {
    const values = new Map()
    const storage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, v) }
    assert.equal(readStoredVoiceProvider(storage), 'gemini')
    storeVoiceProvider('webspeech', storage)
    assert.equal(values.get('aria-voice-provider'), 'webspeech')
    assert.equal(readStoredVoiceProvider(storage), 'webspeech', 'the choice survives a "reload"')
    storeVoiceProvider('gemini', storage)
    assert.equal(readStoredVoiceProvider(storage), 'gemini')
  })

  await check('invalid saved values, and storage that throws, fall back to Gemini TTS without throwing', async () => {
    assert.equal(readStoredVoiceProvider({ getItem: () => 'elevenlabs' }), 'gemini')
    assert.equal(readStoredVoiceProvider({ getItem: () => '' }), 'gemini')
    assert.equal(
      readStoredVoiceProvider({
        getItem: () => {
          throw new Error('storage disabled')
        },
      }),
      'gemini'
    )
    assert.doesNotThrow(() =>
      storeVoiceProvider('webspeech', {
        setItem: () => {
          throw new Error('quota exceeded')
        },
      })
    )
  })

  await check('provider guards and the "other provider" helper', async () => {
    assert.equal(isVoiceProvider('gemini'), true)
    assert.equal(isVoiceProvider('webspeech'), true)
    assert.equal(isVoiceProvider('speechSynthesis'), false)
    assert.equal(isVoiceProvider(undefined), false)
    assert.equal(otherVoiceProvider('gemini'), 'webspeech')
    assert.equal(otherVoiceProvider('webspeech'), 'gemini')
  })

  /* ------------------------------------------------------------------------ */
  section('2. Voice selection (English by default; no voice is a prerequisite)')

  await check('an exact en-US voice is preferred, then any English voice, then the browser default', async () => {
    const voices = [
      { name: 'Google UK English Female', lang: 'en-GB' },
      { name: 'Google US English', lang: 'en-US' },
      { name: 'Google Deutsch', lang: 'de-DE' },
    ]
    assert.equal(pickVoice(voices, 'en-US').name, 'Google US English')
    assert.equal(pickVoice([voices[0], voices[2]], 'en-US').name, 'Google UK English Female')
    assert.equal(pickVoice([voices[2]], 'en-US'), null, 'no English voice -> null (browser default is used)')
    assert.equal(pickVoice([], 'en-US'), null)
    assert.equal(pickVoice([{ name: 'x', lang: 'en_US' }], 'en-US').name, 'x', 'underscore spelling is accepted')
    assert.equal(WEB_SPEECH_DEFAULTS.lang, 'en-US')
    assert.deepEqual([WEB_SPEECH_DEFAULTS.rate, WEB_SPEECH_DEFAULTS.pitch, WEB_SPEECH_DEFAULTS.volume], [1.1, 1.1, 1])
  })

  await check('ARIA prefers a female English voice on Windows, macOS, Edge and Chrome', async () => {
    const windows = [{ name: 'Microsoft David Desktop', lang: 'en-US' }, { name: 'Microsoft Zira Desktop', lang: 'en-US' }]
    assert.equal(pickVoice(windows, 'en-US').name, 'Microsoft Zira Desktop')
    const mac = [{ name: 'Alex', lang: 'en-US' }, { name: 'Samantha', lang: 'en-US' }]
    assert.equal(pickVoice(mac, 'en-US').name, 'Samantha')
    const edge = [{ name: 'Microsoft Mark Online (Natural) - English (United States)', lang: 'en-US' }, { name: 'Microsoft Sonia Online (Natural) - English (United Kingdom)', lang: 'en-GB' }]
    assert.equal(pickVoice(edge, 'en-US').name, 'Microsoft Sonia Online (Natural) - English (United Kingdom)', 'a female voice in the same family beats a male exact-match voice')
    const chrome = [{ name: 'Google UK English Male', lang: 'en-GB' }, { name: 'Google UK English Female', lang: 'en-GB' }]
    assert.equal(pickVoice(chrome, 'en-US').name, 'Google UK English Female')
  })

  await check('with no female English voice, the exact-language voice is used (never a non-English voice)', async () => {
    const male = [{ name: 'Alex', lang: 'en-US' }, { name: 'Daniel', lang: 'en-GB' }, { name: 'Anna', lang: 'de-DE' }]
    assert.equal(pickVoice(male, 'en-US').name, 'Alex')
    assert.equal(pickVoice([{ name: 'Daniel', lang: 'en-GB' }, { name: 'Anna', lang: 'de-DE' }], 'en-US').name, 'Daniel')
    assert.equal(pickVoice([{ name: 'Anna', lang: 'de-DE' }], 'en-US'), null)
  })

  await check('the female-name heuristic matches whole words only (no false matches inside other names)', async () => {
    assert.equal(isLikelyFemaleVoice({ name: 'Samantha', lang: 'en-US' }), true)
    assert.equal(isLikelyFemaleVoice({ name: 'Microsoft Jenny Online (Natural)', lang: 'en-US' }), true)
    assert.equal(isLikelyFemaleVoice({ name: 'Google US English', lang: 'en-US' }), true)
    assert.equal(isLikelyFemaleVoice({ name: 'Voice Female 2', lang: 'en-US' }), true)
    assert.equal(isLikelyFemaleVoice({ name: 'Avalon', lang: 'en-US' }), false, '"ava" inside "Avalon" is not a match')
    assert.equal(isLikelyFemaleVoice({ name: 'Microsoft David Desktop', lang: 'en-US' }), false)
    assert.equal(isLikelyFemaleVoice({ name: 'Google UK English Male', lang: 'en-GB' }), false)
  })

  /* ------------------------------------------------------------------------ */
  section('3. Speech controller (fake port): text, lifecycle, one utterance at a time')

  await check('the reply reaches the browser exactly as generated (no markdown stripping, no rewriting), with the en-US defaults', async () => {
    const r = rig()
    const reply = '**Revenue** rose 12%.\n- North: `up`'
    r.controller.speak(reply, 'm1')
    assert.equal(r.port.sent.length, 1, 'one utterance')
    const spec = r.port.sent[0]
    assert.equal(spec.text, reply)
    assert.deepEqual([spec.lang, spec.rate, spec.pitch, spec.volume], ['en-US', 1.1, 1.1, 1])
    assert.equal(spec.voice.name, 'Google US English')
  })

  await check('no English voice listed: the utterance still speaks, with the browser default voice', async () => {
    const r = rig({ port: { voices: [] } })
    r.controller.speak('Hello there.', 'm1')
    assert.equal(r.port.sent[0].voice, null)
    assert.equal(r.snap().stage, 'speaking')
  })

  await check('lifecycle: speaking -> completed; the microphone is paused once and resumed once', async () => {
    const r = rig()
    r.controller.speak('A short answer.', 'm1')
    assert.equal(r.snap().stage, 'speaking')
    assert.equal(r.snap().messageId, 'm1')
    assert.deepEqual([r.log.start, r.log.end], [1, 0])
    r.port.start()
    r.port.end()
    assert.equal(r.snap().stage, 'completed')
    assert.equal(r.snap().error, null)
    assert.deepEqual([r.log.start, r.log.end], [1, 1])
    assert.deepEqual(r.stages, ['speaking', 'completed'])
  })

  await check('empty or whitespace replies produce no utterance and no microphone change', async () => {
    const r = rig()
    for (const text of ['', '   ', '\n\t']) r.controller.speak(text, 'm')
    assert.equal(r.port.sent.length, 0)
    assert.equal(r.port.cancels, 0)
    assert.deepEqual([r.log.start, r.log.end], [0, 0])
    assert.equal(r.snap().stage, 'idle')
  })

  await check('a new reply cancels the old one first; the old utterance events are ignored; the microphone stays paused across the change', async () => {
    const r = rig()
    r.controller.speak('First reply.', 'm1')
    r.controller.speak('Second reply.', 'm2')
    assert.equal(r.port.cancels, 2, 'cancel before each utterance')
    assert.equal(r.port.sent.length, 2)
    assert.equal(r.snap().messageId, 'm2')
    r.port.end(0) // late end of the first reply
    r.port.fail('interrupted', 0)
    assert.equal(r.snap().stage, 'speaking', 'the first reply cannot end the second')
    assert.equal(r.snap().messageId, 'm2')
    assert.deepEqual([r.log.start, r.log.end], [1, 0], 'mic: one pause, no resume in between')
    r.port.end(1)
    assert.equal(r.snap().stage, 'completed')
    assert.deepEqual([r.log.start, r.log.end], [1, 1])
  })

  await check('Stop while speaking: cancels the browser once, shows interrupted, resumes the microphone once, and late events change nothing', async () => {
    const r = rig()
    r.controller.speak('A long reply that will be stopped.', 'm1')
    r.controller.stop()
    assert.equal(r.port.cancels, 2, 'once when the reply started (cancel-before-speak) and once for Stop')
    assert.equal(r.snap().stage, 'interrupted')
    assert.deepEqual([r.log.start, r.log.end], [1, 1])
    r.port.end()
    r.port.fail('interrupted')
    assert.equal(r.snap().stage, 'interrupted')
    assert.equal(r.log.end, 1, 'no second resume')
    await sleep(30)
    assert.equal(r.snap().stage, 'idle', 'interrupted is transient')
  })

  await check('Stop when nothing is speaking does nothing (never touches the browser speech queue, so Gemini is unaffected)', async () => {
    const r = rig()
    r.controller.stop()
    r.controller.stop()
    assert.equal(r.port.cancels, 0)
    assert.equal(r.snap().stage, 'idle')
    assert.deepEqual([r.log.start, r.log.end], [0, 0])
  })

  await check('the browser reporting "interrupted" on its own (another tab, the OS) shows interrupted, not an error', async () => {
    const r = rig()
    r.controller.speak('Something interrupts this.', 'm1')
    r.port.fail('interrupted')
    assert.equal(r.snap().stage, 'interrupted')
    assert.equal(r.snap().error, null)
    assert.equal(r.log.end, 1)
  })

  /* ------------------------------------------------------------------------ */
  section('4. Speech controller: errors, unsupported browsers, watchdog, unmount')

  await check('browser errors become clear, user-safe messages and always release the microphone', async () => {
    const cases = [
      ['not-allowed', /blocked/],
      ['network', /internet/],
      ['audio-busy', /busy/],
      ['language-unavailable', /English voice/],
      ['synthesis-failed', /generate speech/],
    ]
    for (const [code, pattern] of cases) {
      const r = rig()
      r.controller.speak('Reply.', 'm1')
      r.port.fail(code)
      assert.equal(r.snap().stage, 'error', code)
      assert.match(r.snap().error, pattern, code)
      assert.equal(r.log.end, 1, `${code}: microphone resumed`)
    }
    const unknown = rig()
    unknown.controller.speak('Reply.', 'm1')
    unknown.port.fail('something-new')
    assert.equal(unknown.snap().error, GENERIC)
  })

  await check('an error can be dismissed; the chat text is not affected (the controller never touches messages)', async () => {
    const r = rig()
    r.controller.speak('Reply.', 'm1')
    r.port.fail('network')
    r.controller.clearError()
    assert.equal(r.snap().stage, 'idle')
    assert.equal(r.snap().error, null)
  })

  await check('an unsupported browser: a clear message, no utterance, no microphone change, and the speech state is not stuck', async () => {
    const r = rig({ port: { supported: false } })
    r.controller.speak('Reply.', 'm1')
    assert.equal(r.snap().stage, 'error')
    assert.equal(r.snap().error, WEB_SPEECH_UNSUPPORTED_MESSAGE)
    assert.match(WEB_SPEECH_UNSUPPORTED_MESSAGE, /Gemini TTS/, 'tells the user how to get voice back')
    assert.equal(r.port.sent.length, 0)
    assert.deepEqual([r.log.start, r.log.end], [0, 0])
  })

  await check('the browser refusing an utterance outright ends in an error (never in "speaking")', async () => {
    const r = rig({ port: { speakThrows: true } })
    r.controller.speak('Reply.', 'm1')
    assert.equal(r.snap().stage, 'error')
    assert.equal(r.snap().error, GENERIC)
    assert.deepEqual([r.log.start, r.log.end], [1, 1])
  })

  await check('watchdog: a reply the browser never finishes ends by itself (with a clear error); a finished reply does not trip it', async () => {
    const stuck = rig({ watchdogMs: () => 20 })
    stuck.controller.speak('Never ends.', 'm1')
    await sleep(45)
    assert.equal(stuck.snap().stage, 'error')
    assert.match(stuck.snap().error, /stopped responding/)
    assert.equal(stuck.port.cancels >= 2, true, 'the browser was told to stop')
    assert.equal(stuck.log.end, 1)

    const fine = rig({ watchdogMs: () => 20 })
    fine.controller.speak('Ends quickly.', 'm1')
    fine.port.end()
    await sleep(45)
    assert.equal(fine.snap().stage, 'completed', 'the watchdog did not override the real end')
    assert.equal(fine.log.end, 1)
  })

  await check('unmount while speaking: the browser is told to stop once, the microphone is released once, and nothing updates afterwards', async () => {
    const r = rig()
    r.controller.speak('Playing when the page closes.', 'm1')
    let notifications = 0
    r.controller.subscribe(() => notifications++)
    r.controller.dispose()
    assert.equal(r.port.cancels, 2)
    assert.equal(r.log.end, 1)
    const before = notifications
    r.port.end()
    r.port.fail('interrupted')
    await sleep(30)
    assert.equal(notifications, before, 'no state updates after dispose')
    r.controller.dispose() // twice is fine
    assert.equal(r.log.end, 1)
  })

  await check('React Strict Mode: dispose then reuse works (the controller can speak again)', async () => {
    const r = rig()
    r.controller.dispose()
    r.controller.speak('Used after a Strict Mode remount.', 'm2')
    assert.equal(r.snap().stage, 'speaking')
    r.port.end()
    assert.equal(r.snap().stage, 'completed')
  })

  /* ------------------------------------------------------------------------ */
  section('5. Real port wiring (fake synthesis and utterance classes, no speech)')

  await check('isWebSpeechSupported and the port report unsupported when the browser lacks the APIs', async () => {
    assert.equal(createBrowserSpeechPort({ synth: null, Utterance: null }).isSupported, false)
    assert.equal(createBrowserSpeechPort({ synth: fakeSynth(), Utterance: null }).isSupported, false)
    assert.equal(createBrowserSpeechPort({ synth: fakeSynth(), Utterance: FakeUtterance }).isSupported, true)
    assert.equal(typeof isWebSpeechSupported(), 'boolean', 'checking support never throws in Node')
  })

  await check('the port builds one SpeechSynthesisUtterance with the exact text and settings, the matching voice object, and hands it to speechSynthesis.speak()', async () => {
    const realVoice = { name: 'Google US English', lang: 'en-US' }
    const synth = fakeSynth([realVoice])
    const port = createBrowserSpeechPort({ synth, Utterance: FakeUtterance })
    const events = []
    port.speak({
      text: 'Exact text.',
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: { name: 'Google US English', lang: 'en-US' },
      onStart: () => events.push('start'),
      onEnd: () => events.push('end'),
      onError: (code) => events.push(`error:${code}`),
    })
    assert.equal(synth.spoken.length, 1)
    const utterance = synth.spoken[0]
    assert.ok(utterance instanceof FakeUtterance)
    assert.equal(utterance.text, 'Exact text.')
    assert.deepEqual([utterance.lang, utterance.rate, utterance.pitch, utterance.volume], ['en-US', 1, 1, 1], 'the port passes the spec values through unchanged')
    assert.equal(utterance.voice, realVoice, 'the browser voice object is used, matched by name')
    utterance.onstart()
    utterance.onend()
    port.speak({ text: 'Failing.', lang: 'en-US', rate: 1, pitch: 1, volume: 1, voice: null, onStart: () => {}, onEnd: () => {}, onError: (code) => events.push(`error:${code}`) })
    synth.spoken[1].onerror({ error: 'network' })
    assert.deepEqual(events, ['start', 'end', 'error:network'])
  })

  await check('cancel() goes to speechSynthesis.cancel(); voices are read live (a late voice list is picked up on the next reply)', async () => {
    const synth = fakeSynth([])
    const port = createBrowserSpeechPort({ synth, Utterance: FakeUtterance })
    assert.deepEqual(port.voices(), [], 'no voices yet: the default is used, nothing waits')
    synth.voiceList = [{ name: 'Late English', lang: 'en-GB' }]
    assert.equal(pickVoice(port.voices()).name, 'Late English', 'the list that arrives later (voiceschanged) is used next time')
    port.cancel()
    assert.equal(synth.cancels, 1)
  })

  /* ------------------------------------------------------------------------ */
  section('6. Routing between providers (pure functions)')

  const geminiView = { stage: 'speaking', isSpeaking: true, target: 'avatar', currentSpeakingMessageId: 'g1', segmentNumber: 1, segmentCount: 3, speechError: null, speechNotice: null }

  await check('the browser source: speaking -> target "browser" (never "avatar"), with the message; completed -> nothing playing', async () => {
    const speaking = toBrowserSource({ stage: 'speaking', messageId: 'w1', error: null })
    assert.equal(speaking.isSpeaking, true)
    assert.equal(speaking.target, 'browser', 'the avatar must not show as speaking')
    assert.equal(speaking.currentSpeakingMessageId, 'w1')
    const done = toBrowserSource({ stage: 'completed', messageId: 'w1', error: null })
    assert.equal(done.isSpeaking, false)
    assert.equal(done.target, null)
    assert.equal(done.currentSpeakingMessageId, null)
  })

  await check('errors and interruptions from the browser reach the UI with their own text', async () => {
    const failed = toBrowserSource({ stage: 'error', messageId: 'w1', error: GENERIC })
    assert.equal(failed.speechError, GENERIC)
    assert.equal(failed.isSpeaking, false)
    const stopped = toBrowserSource({ stage: 'interrupted', messageId: 'w1', error: null })
    assert.equal(stopped.stage, 'interrupted')
    assert.equal(stopped.isSpeaking, false)
  })

  await check('selectVoiceView shows only the selected provider (the other provider state is never displayed)', async () => {
    const browserSource = toBrowserSource({ stage: 'speaking', messageId: 'w1', error: null })
    assert.equal(selectVoiceView('gemini', geminiView, browserSource), geminiView)
    assert.equal(selectVoiceView('webspeech', geminiView, browserSource), browserSource)
    assert.equal(selectVoiceView('webspeech', geminiView, toBrowserSource({ stage: 'idle', messageId: null, error: null })).isSpeaking, false, 'a Gemini avatar speech does not leak into Web Speech mode')
  })

  /* ------------------------------------------------------------------------ */
  section('7. Gemini TTS is unchanged and the browser voice stays independent (static checks)')

  const read = (p) => readFileSync(resolve(root, p), 'utf8')
  const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
  const walk = (dir) =>
    readdirSync(resolve(root, dir)).flatMap((name) => {
      const full = join(dir, name)
      return statSync(resolve(root, full)).isDirectory() ? walk(full) : [full]
    })
  const sha = (p) => createHash('sha256').update(readFileSync(resolve(root, p))).digest('hex').slice(0, 16).toUpperCase()

  // SHA-256 prefixes recorded immediately before Phase 2D. Any change to these files fails this check.
  const GEMINI_AND_AVATAR_FILES = {
    'src/hooks/useAvatarSpeech.ts': '0C66EB6163125965',
    'src/services/speechResponseController.ts': '58E83429362ECA24',
    'src/services/geminiTTS.ts': '57EEA2069D6F764F',
    'src/services/liveAvatarService.ts': '50FCF35DB0F0481A',
    'src/services/liveAvatarController.ts': '1971EE79F814EEE8',
    'src/hooks/useLiveAvatar.ts': '6C0EE960C95856F3',
    'src/services/avatarPlayback.ts': '8D9B13EA4301488E',
    'src/services/audioQueue.ts': '67D57572C945AFCE',
    'src/services/browserAudioPlayer.ts': 'BDF404E043D61E5D',
    'src/utils/audioProcessor.ts': '3ABBAEAEA84591CE',
    'src/utils/textSegmenter.ts': '60B9D7991F088729',
    'src/types/speech.ts': '3B9ADD2AC71E9C5A',
    'src/components/Avatar/AvatarPanel.tsx': 'B995F32469D13CB4',
    'src/components/Chat/ChatInput.tsx': '0F74086AD8B1C989',
    'src/components/Chat/ChatWindow.tsx': '99F767CF21438E1C',
    'src/components/Chat/MessageBubble.tsx': '686FB2B7DB05217E',
    'src/hooks/useSpeechRecognition.ts': 'AC3C04B6BD21F812',
    'src/services/speechRecognitionService.ts': 'F7B7A513783EC9B1',
    'server/geminiTts/config.ts': 'B1A91722B7C9F729',
    'server/geminiTts/geminiTtsApi.ts': 'CE961E4BFAABD2F7',
    'server/geminiTts/handlers.ts': '094941938104A598',
  }

  await check('the Gemini TTS, LiveAvatar, audio pipeline, STT and server TTS files are byte-for-byte unchanged (21 files)', async () => {
    for (const [file, expected] of Object.entries(GEMINI_AND_AVATAR_FILES)) {
      assert.equal(sha(file), expected, `${file} was modified`)
    }
  })

  await check('the Gemini and LiveAvatar files never reference the browser voice or the provider setting', async () => {
    for (const file of Object.keys(GEMINI_AND_AVATAR_FILES)) {
      assert.ok(!/speechSynthesis|SpeechSynthesis|webSpeech|WebSpeech|voiceProvider|useVoiceOutput/.test(strip(read(file))), file)
    }
  })

  await check('browser speech synthesis is used only by webSpeechService.ts (no other file touches window.speechSynthesis)', async () => {
    const owners = walk('src')
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .filter((f) => /speechSynthesis|SpeechSynthesisUtterance/.test(strip(read(f))))
      .map((f) => f.replace(/\\/g, '/'))
    assert.deepEqual(owners, ['src/services/webSpeechService.ts'])
  })

  await check('the Web Speech modules never touch the avatar, Gemini, a network request or the audio pipeline', async () => {
    // (The selector's option text names the Gemini and LiveAvatar options for the user; it has no logic of its own.)
    for (const file of ['src/services/webSpeechService.ts', 'src/services/webSpeechController.ts', 'src/services/voiceProvider.ts', 'src/services/voiceRouting.ts', 'src/hooks/useWebSpeech.ts']) {
      const code = strip(read(file))
      assert.ok(!/repeatAudio|speakAudio|interrupt\(\)|liveAvatar|LiveAvatar|avatar|geminiTTS|GEMINI|generativelanguage|fetch\(|new Audio|<audio|import\.meta\.env|process\.env|API_KEY/.test(code), file)
    }
  })

  await check('Dashboard routes the reply through the provider-aware speak (the same call as before) and Speak again uses it too', async () => {
    const dashboard = strip(read('src/pages/Dashboard.tsx'))
    assert.match(dashboard, /useVoiceOutput\(\{\s*avatar,/)
    assert.ok(!/useAvatarSpeech/.test(dashboard), 'the Dashboard no longer calls the Gemini hook directly')
    assert.match(dashboard, /appendMessage\(newAssistantMessage\)\s*\n\s*if \(isSpeakableAssistantResponse\(content\)\) \{\s*\n\s*void speak\(content, newAssistantMessage\.id\)/, 'text is shown first, then the same text is spoken')
    assert.match(dashboard, /void speak\(message\.content, message\.id\)/, 'Speak again')
    assert.equal((dashboard.match(/runGuardedConversation\(/g) || []).length, 1, 'still one LLM path')
    assert.equal((dashboard.match(/useLiveAvatar\(\)/g) || []).length, 1, 'still one avatar session')
    assert.match(dashboard, /onVoiceProviderChange=\{setVoiceProvider\}/)
  })

  await check('the chat header offers both providers, Gemini TTS first and selected by default, with clear labels', async () => {
    const selector = read('src/components/Chat/VoiceProviderSelector.tsx')
    assert.match(selector, /value: 'gemini',\s*label: 'Gemini TTS'/)
    assert.match(selector, /value: 'webspeech',\s*label: 'Web Speech API'/)
    assert.match(selector, /aria-pressed=\{selected\}/)
    assert.match(read('src/components/Chat/ChatPanel.tsx'), /voiceProvider = 'gemini'/)
  })

  await check('no new dependencies; the LiveAvatar SDK stays at 0.0.20', async () => {
    const pkg = JSON.parse(read('package.json'))
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@google/genai', '@heygen/liveavatar-web-sdk', '@tailwindcss/vite', 'lucide-react', 'papaparse', 'react', 'react-dom', 'tailwindcss'])
    assert.match(pkg.dependencies['@heygen/liveavatar-web-sdk'], /^\^?0\.0\.20$/)
  })

  await check('no secret or session token appears in the new files or in anything they log', async () => {
    for (const file of ['src/services/webSpeechService.ts', 'src/services/webSpeechController.ts', 'src/services/voiceProvider.ts', 'src/services/voiceRouting.ts', 'src/hooks/useWebSpeech.ts', 'src/hooks/useVoiceOutput.ts']) {
      assert.ok(!/AIza|sessionToken|session_token|API_KEY/.test(read(file)), file)
    }
    for (const line of logged) assert.ok(!/AIza|sk-|token=/.test(line), line)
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
