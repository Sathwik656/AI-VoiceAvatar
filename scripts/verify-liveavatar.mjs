/**
 * Offline verification of the LiveAvatar Phase 1 integration.
 *
 * NO external API is contacted. Every LiveAvatar call is a mock, every
 * credential is a fake string, and a guard replaces global fetch so that any
 * request to a non-local address fails the run.
 *
 *   npm run verify:avatar
 *
 * Covers: serverless handlers (token + safety-net stop; requests sent upstream,
 * validation, error handling, secret hygiene), proof that the server no longer
 * starts sessions, the browser session + controller lifecycle against a fake
 * LiveAvatarSession (official SDK API surface, real SDK enums), the dev API
 * route, and static checks (SDK usage, no direct LiveKit use, no secret in
 * client code or bundle, gitignore, UI).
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
let currentFetch = null
globalThis.fetch = async (input, init) => {
  if (currentFetch) return currentFetch(input, init)
  const url = String(input?.url ?? input)
  if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) return realFetch(input, init)
  blockedRequests.push(url)
  throw new Error(`NETWORK BLOCKED: ${url}`)
}
/** Runs `fn` with a fake global fetch (used by the browser-side code). */
async function withFetch(fake, fn) {
  const previous = currentFetch
  currentFetch = fake
  try {
    return await fn()
  } finally {
    currentFetch = previous
  }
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

/* ------------------------------ fake credentials ---------------------------- */

const FAKE_KEY = 'fake-api-key-SECRET-0123456789'
const FAKE_AVATAR = '11111111-2222-4333-8444-555555555555'
const FAKE_SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const FAKE_SESSION_TOKEN = `${b64({ alg: 'none' })}.${b64({ sid: FAKE_SESSION_ID })}.sig_fake`
const ENV = { AVATAR_API_KEY: FAKE_KEY, AVATAR_ID: FAKE_AVATAR }

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A fake LiveAvatar API. `routes` maps a path to a function returning a Response. */
function upstream(routes) {
  const calls = []
  const fetcher = async (url, init = {}) => {
    const path = new URL(url).pathname
    calls.push({ url: String(url), path, method: init.method, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined })
    const handler = routes[path]
    if (!handler) return json(404, { code: 4040, message: 'not found' })
    return typeof handler === 'function' ? handler(calls.at(-1)) : handler
  }
  return { fetcher, calls }
}

const okToken = () => json(200, { code: 1000, data: { session_id: FAKE_SESSION_ID, session_token: FAKE_SESSION_TOKEN }, message: 'ok' })
const okStop = () => json(200, { code: 1000, data: null, message: 'ok' })

const ORIGIN = 'https://aria.example.com'
function req(path, { method = 'POST', body, headers = {}, raw } = {}) {
  const init = { method, headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-host': 'aria.example.com', ...headers } }
  if (method !== 'GET' && method !== 'HEAD') init.body = raw ?? (body === undefined ? '{}' : JSON.stringify(body))
  return new Request(`${ORIGIN}/api/liveavatar/${path}`, init)
}

/* ---------------------------------- run ------------------------------------- */

const vite = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  server: { middlewareMode: true },
  optimizeDeps: { noDiscovery: true },
})

// Anything the code under test logs is captured so we can prove no secret is logged.
const logged = []
const realWarn = console.warn
const realError = console.error
console.warn = (...a) => logged.push(a.join(' '))
console.error = (...a) => logged.push(a.join(' '))
const restoreConsole = () => {
  console.warn = realWarn
  console.error = realError
}

try {
  const { createHandlers } = await vite.ssrLoadModule('/server/liveavatar/handlers.ts')
  const service = await vite.ssrLoadModule('/src/services/liveAvatarService.ts')
  const { AvatarController, SESSION_ENDED_NOTICE, VIDEO_NOT_READY_MESSAGE } = await vite.ssrLoadModule('/src/services/liveAvatarController.ts')

  const handlersFor = (routes, env = ENV) => {
    const up = upstream(routes)
    return { ...createHandlers({ env, fetcher: up.fetcher }), up }
  }
  const errorOf = async (response) => (await response.json()).error
  const everything = (value) => JSON.stringify(value)

  /* ------------------------------------------------------------------------ */
  section('1. POST /api/liveavatar/token (create session token)')

  await check('calls LiveAvatar with X-API-KEY, mode LITE, the preset avatar and is_sandbox: true', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken })
    const response = await h.createToken(req('token'))
    assert.equal(response.status, 200)
    assert.equal(h.up.calls.length, 1)
    const call = h.up.calls[0]
    assert.equal(call.url, 'https://api.liveavatar.com/v1/sessions/token')
    assert.equal(call.method, 'POST')
    assert.equal(call.headers['X-API-KEY'], FAKE_KEY)
    assert.deepEqual(call.body, { mode: 'LITE', avatar_id: FAKE_AVATAR, is_sandbox: true })
  })
  await check('returns only the session id and token, never the API key', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken })
    const response = await h.createToken(req('token'))
    const body = await response.json()
    assert.deepEqual(Object.keys(body).sort(), ['sessionId', 'sessionToken'])
    assert.equal(body.sessionId, FAKE_SESSION_ID)
    assert.equal(body.sessionToken, FAKE_SESSION_TOKEN)
    assert.ok(!everything(body).includes(FAKE_KEY))
    assert.equal(response.headers.get('cache-control'), 'no-store')
  })
  await check('the avatar ID comes from the server environment, never from the request', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken })
    await h.createToken(req('token', { body: { avatar_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', is_sandbox: false, mode: 'FULL' } }))
    assert.deepEqual(h.up.calls[0].body, { mode: 'LITE', avatar_id: FAKE_AVATAR, is_sandbox: true })
  })
  await check('missing AVATAR_API_KEY / AVATAR_ID -> 500 naming the variable, no upstream call', async () => {
    for (const [env, name] of [[{ AVATAR_ID: FAKE_AVATAR }, 'AVATAR_API_KEY'], [{ AVATAR_API_KEY: FAKE_KEY }, 'AVATAR_ID'], [{}, 'AVATAR_API_KEY']]) {
      const h = handlersFor({ '/v1/sessions/token': okToken }, env)
      const response = await h.createToken(req('token'))
      assert.equal(response.status, 500)
      const error = await errorOf(response)
      assert.equal(error.code, 'SERVER_NOT_CONFIGURED')
      assert.ok(error.message.includes(name))
      assert.equal(h.up.calls.length, 0)
    }
  })
  await check('an AVATAR_ID that is not a UUID is rejected without echoing it', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken }, { AVATAR_API_KEY: FAKE_KEY, AVATAR_ID: 'not-a-uuid-SECRETISH' })
    const response = await h.createToken(req('token'))
    assert.equal(response.status, 500)
    assert.ok(!everything(await response.json()).includes('SECRETISH'))
    assert.equal(h.up.calls.length, 0)
  })

  /* ------------------------------------------------------------------------ */
  section('2. The server never starts sessions (the Web SDK does, in the browser)')

  await check('the token flow only ever calls /v1/sessions/token upstream; /v1/sessions/start is never called', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken, '/v1/sessions/start': () => json(500, {}) })
    await h.createToken(req('token'))
    assert.deepEqual(h.up.calls.map((c) => c.path), ['/v1/sessions/token'])
  })
  await check('the handlers expose token and stop only: no start handler exists', async () => {
    const h = createHandlers({ env: ENV, fetcher: upstream({}).fetcher })
    assert.deepEqual(Object.keys(h).sort(), ['createToken', 'stop'])
    const handlersModule = await vite.ssrLoadModule('/server/liveavatar/handlers.ts')
    assert.deepEqual(Object.keys(handlersModule).sort(), ['createHandlers', 'handleCreateToken', 'handleStop'])
    const apiModule = await vite.ssrLoadModule('/server/liveavatar/liveAvatarApi.ts')
    assert.deepEqual(Object.keys(apiModule).sort(), ['createSessionToken', 'stopSession'])
  })
  await check('there is no api/liveavatar/start route (only token.ts and stop.ts)', async () => {
    assert.deepEqual(readdirSync(resolve(root, 'api/liveavatar')).sort(), ['stop.ts', 'token.ts'])
  })

  /* ------------------------------------------------------------------------ */
  section('3. POST /api/liveavatar/stop (stop session)')

  await check('stops the session with the server-side key and a USER_CLOSED reason', async () => {
    const h = handlersFor({ '/v1/sessions/stop': okStop })
    const response = await h.stop(req('stop', { body: { sessionId: FAKE_SESSION_ID } }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { stopped: true, alreadyEnded: false })
    const call = h.up.calls[0]
    assert.equal(call.url, 'https://api.liveavatar.com/v1/sessions/stop')
    assert.equal(call.headers['X-API-KEY'], FAKE_KEY)
    assert.deepEqual(call.body, { session_id: FAKE_SESSION_ID, reason: 'USER_CLOSED' })
  })
  await check('a session LiveAvatar no longer knows (already ended) counts as stopped', async () => {
    const h = handlersFor({ '/v1/sessions/stop': () => json(404, { code: 4040, message: 'Session not found' }) })
    const response = await h.stop(req('stop', { body: { sessionId: FAKE_SESSION_ID } }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { stopped: true, alreadyEnded: true })
  })
  await check('an invalid session id is rejected before any upstream call', async () => {
    for (const body of [{}, { sessionId: 'abc' }, { sessionId: 5 }, { sessionId: '../../x' }]) {
      const h = handlersFor({ '/v1/sessions/stop': okStop })
      const response = await h.stop(req('stop', { body }))
      assert.equal(response.status, 400)
      assert.equal(h.up.calls.length, 0)
    }
  })
  await check('stop without a configured API key fails safely', async () => {
    const h = handlersFor({ '/v1/sessions/stop': okStop }, {})
    const response = await h.stop(req('stop', { body: { sessionId: FAKE_SESSION_ID } }))
    assert.equal(response.status, 500)
    assert.equal(h.up.calls.length, 0)
  })

  /* ------------------------------------------------------------------------ */
  section('4. Request validation')

  await check('only POST is accepted (405 with Allow), nothing is forwarded', async () => {
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const h = handlersFor({ '/v1/sessions/token': okToken })
      const response = await h.createToken(req('token', { method }))
      assert.equal(response.status, 405, method)
      assert.equal(response.headers.get('allow'), 'POST')
      assert.equal(h.up.calls.length, 0)
    }
  })
  await check('a non-JSON content type is refused (415)', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken })
    const response = await h.createToken(req('token', { headers: { 'content-type': 'text/plain' } }))
    assert.equal(response.status, 415)
    assert.equal(h.up.calls.length, 0)
  })
  await check('a request from another origin is refused (403); the same origin is accepted', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken })
    const foreign = await h.createToken(req('token', { headers: { origin: 'https://evil.example' } }))
    assert.equal(foreign.status, 403)
    assert.equal(h.up.calls.length, 0)
    const same = await h.createToken(req('token'))
    assert.equal(same.status, 200)
    const noOrigin = new Request(`${ORIGIN}/api/liveavatar/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal((await h.createToken(noOrigin)).status, 200, 'non-browser callers have no Origin header')
  })
  await check('malformed, non-object and oversized bodies are rejected', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken })
    assert.equal((await h.createToken(req('token', { raw: '{not json' }))).status, 400)
    assert.equal((await h.createToken(req('token', { raw: '[1,2]' }))).status, 400)
    assert.equal((await h.createToken(req('token', { raw: '"text"' }))).status, 400)
    assert.equal((await h.createToken(req('token', { raw: JSON.stringify({ pad: 'x'.repeat(20_000) }) }))).status, 413)
    assert.equal(h.up.calls.length, 0)
  })
  await check('every response carries Cache-Control: no-store and no CORS headers', async () => {
    const h = handlersFor({ '/v1/sessions/token': okToken })
    for (const response of [await h.createToken(req('token')), await h.createToken(req('token', { method: 'GET' }))]) {
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('access-control-allow-origin'), null)
    }
  })

  /* ------------------------------------------------------------------------ */
  section('5. Upstream errors are handled without leaking anything')

  const failures502 = [
    ['401 -> credentials message', () => json(401, { code: 4010, message: 'bad key' }), 502, 'UPSTREAM_AUTH_FAILED'],
    ['403 -> credentials message', () => json(403, { message: 'forbidden' }), 502, 'UPSTREAM_AUTH_FAILED'],
    ['422 -> rejected with the upstream reason', () => json(422, { detail: [{ loc: ['body'], msg: 'avatar not available', type: 'x' }] }), 502, 'UPSTREAM_REJECTED'],
    ['429 -> rate limited', () => json(429, { message: 'slow down' }), 429, 'UPSTREAM_RATE_LIMITED'],
    ['500 -> unavailable', () => json(500, { message: 'boom' }), 502, 'UPSTREAM_ERROR'],
    ['503 with an HTML body -> unavailable', () => new Response('<html>down</html>', { status: 503 }), 502, 'UPSTREAM_ERROR'],
    ['200 with a non-JSON body -> invalid response', () => new Response('ok', { status: 200 }), 502, 'UPSTREAM_INVALID_RESPONSE'],
    ['200 without data -> invalid response', () => json(200, { code: 1000, message: 'weird' }), 502, 'UPSTREAM_INVALID_RESPONSE'],
  ]
  for (const [name, route, status, code] of failures502) {
    await check(name, async () => {
      const h = handlersFor({ '/v1/sessions/token': route })
      const response = await h.createToken(req('token'))
      assert.equal(response.status, status)
      const error = await errorOf(response)
      assert.equal(error.code, code)
      assert.ok(typeof error.message === 'string' && error.message.length > 0)
      assert.ok(!everything(error).includes(FAKE_KEY))
    })
  }
  await check('network failure and timeout are reported as 502 / 504', async () => {
    const down = createHandlers({ env: ENV, fetcher: async () => { throw new TypeError('fetch failed: connect ECONNREFUSED') } })
    const r1 = await down.createToken(req('token'))
    assert.equal(r1.status, 502)
    assert.equal((await errorOf(r1)).code, 'UPSTREAM_UNREACHABLE')

    const slow = createHandlers({ env: ENV, fetcher: async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e } })
    const r2 = await slow.createToken(req('token'))
    assert.equal(r2.status, 504)
    assert.equal((await errorOf(r2)).code, 'UPSTREAM_TIMEOUT')
  })
  await check('an upstream message that echoes the API key or token is redacted', async () => {
    const h = handlersFor({
      '/v1/sessions/token': () => json(422, { message: `invalid key ${FAKE_KEY} supplied` }),
      '/v1/sessions/stop': () => json(400, { message: `bad key ${FAKE_KEY}` }),
    })
    const a = await (await h.createToken(req('token'))).json()
    const b = await (await h.stop(req('stop', { body: { sessionId: FAKE_SESSION_ID } }))).json()
    assert.ok(!everything(a).includes(FAKE_KEY) && everything(a).includes('[redacted]'))
    assert.ok(!everything(b).includes(FAKE_KEY) && everything(b).includes('[redacted]'))
  })
  await check('an unexpected exception inside a handler becomes a generic 500 with no details', async () => {
    const h = createHandlers({ env: ENV, fetcher: async () => { throw new RangeError(`internal ${FAKE_KEY}`) } })
    const response = await h.createToken(req('token'))
    assert.ok([500, 502].includes(response.status))
    assert.ok(!everything(await response.json()).includes(FAKE_KEY))
  })
  await check('nothing the handlers or browser session code log contains the API key or a session token', async () => {
    const text = logged.join('\n')
    for (const secret of [FAKE_KEY, FAKE_SESSION_TOKEN]) {
      assert.ok(!text.includes(secret), secret.slice(0, 12))
    }
  })

  /* ------------------------------------------------------------------------ */
  section('6. Browser API wrappers')

  await check('requestSessionToken calls the local token endpoint and validates the response', async () => {
    const seen = []
    const fake = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body), method: init.method })
      return json(200, { sessionId: FAKE_SESSION_ID, sessionToken: FAKE_SESSION_TOKEN })
    }
    await withFetch(fake, async () => {
      const ac = new AbortController()
      assert.deepEqual(await service.requestSessionToken(ac.signal), { sessionId: FAKE_SESSION_ID, sessionToken: FAKE_SESSION_TOKEN })
    })
    assert.deepEqual(seen.map((s) => s.url), ['/api/liveavatar/token'])
    assert.ok(seen.every((s) => s.method === 'POST'))
    assert.equal(typeof service.requestStartSession, 'undefined', 'the browser no longer has a server-side start request')
  })
  await check('server error messages are surfaced; network and non-JSON failures get friendly text', async () => {
    const ac = new AbortController()
    await withFetch(async () => json(502, { error: { code: 'UPSTREAM_AUTH_FAILED', message: 'Server says no.' } }), async () => {
      await assert.rejects(service.requestSessionToken(ac.signal), (e) => e instanceof service.AvatarError && e.message === 'Server says no.')
    })
    await withFetch(async () => new Response('<html>spa</html>', { status: 404 }), async () => {
      await assert.rejects(service.requestSessionToken(ac.signal), (e) => /HTTP 404/.test(e.message))
    })
    await withFetch(async () => { throw new TypeError('Failed to fetch') }, async () => {
      await assert.rejects(service.requestSessionToken(ac.signal), (e) => /Could not reach the avatar service/.test(e.message))
    })
    await withFetch(async () => json(200, { sessionId: 1 }), async () => {
      await assert.rejects(service.requestSessionToken(ac.signal), (e) => e instanceof service.AvatarError)
    })
  })

  /* ------------------------------------------------------------------------ */
  section('7. Session and controller lifecycle (fake SDK session, mocked API)')

  // The REAL SDK's enum values, with a fake LiveAvatarSession that mirrors the
  // behaviour of 0.0.20 that matters here:
  //  - stop() only acts when the session is CONNECTED (assertConnected);
  //  - a failed start() cleans up, emits SESSION_DISCONNECTED(SESSION_START_FAILED), then rejects;
  //  - start() can hang (its event-WebSocket promise never rejects).
  const realSdk = await import('@heygen/liveavatar-web-sdk')
  const { SessionEvent, SessionState, SessionDisconnectReason } = realSdk
  const sessions = []
  let sdkBehavior = {}
  class FakeSession extends EventEmitter {
    constructor(token, config) {
      super()
      this.token = token
      this.config = config
      this.state = SessionState.INACTIVE
      this.startCalls = 0
      this.stopCalls = 0
      this.stopped = 0
      this.attached = []
      this.voiceChatStops = 0
      this.voiceChat = { stop: () => { this.voiceChatStops++ } }
      sessions.push(this)
    }
    async start() {
      this.startCalls++
      this.state = SessionState.CONNECTING
      const { start = 'ok', ready = 'before' } = sdkBehavior
      if (start === 'fail') {
        this.state = SessionState.DISCONNECTED
        this.emit(SessionEvent.SESSION_DISCONNECTED, SessionDisconnectReason.SESSION_START_FAILED)
        throw new Error(`start rejected for ${this.token}`)
      }
      if (start === 'hang') {
        return new Promise((resolve) => {
          this.finishStart = () => {
            this.state = SessionState.CONNECTED
            resolve()
          }
        })
      }
      if (ready === 'before') this.emit(SessionEvent.SESSION_STREAM_READY)
      await sleep(3)
      this.state = SessionState.CONNECTED
      if (ready === 'after') setTimeout(() => this.emit(SessionEvent.SESSION_STREAM_READY), 5)
    }
    async stop() {
      this.stopCalls++
      if (this.state !== SessionState.CONNECTED) return // like the SDK: only a connected session can be stopped
      this.stopped++
      this.state = SessionState.DISCONNECTED
      this.emit(SessionEvent.SESSION_DISCONNECTED, SessionDisconnectReason.CLIENT_INITIATED)
    }
    attach(element) {
      this.attached.push(element)
      element.srcObject = 'stream'
    }
    /** The server or the connection ends the session. */
    end(reason) {
      this.state = SessionState.DISCONNECTED
      this.emit(SessionEvent.SESSION_DISCONNECTED, reason)
    }
  }
  const fakeLoadSdk = async () => ({ ...realSdk, LiveAvatarSession: FakeSession })
  const makeVideo = () => ({
    srcObject: null,
    paused: false,
    muted: true,
    pause() { this.paused = true },
    async play() { this.paused = false },
  })

  /** Controller wired to a mocked serverless API (global fetch) and the fake SDK. */
  function rig({ tokenFails = false, tokenDelay = 0, startTimeoutMs = 80 } = {}) {
    const api = { token: 0, stop: [], other: [] }
    let sessionCounter = 0
    const fake = async (url, init) => {
      const path = String(url)
      const body = JSON.parse(init.body)
      if (path.endsWith('/token')) {
        api.token++
        if (tokenDelay) await sleep(tokenDelay)
        if (tokenFails) return json(502, { error: { code: 'UPSTREAM_ERROR', message: 'LiveAvatar is unavailable right now (HTTP 500). Please try again.' } })
        sessionCounter++
        return json(200, { sessionId: `00000000-0000-4000-8000-00000000000${sessionCounter}`, sessionToken: FAKE_SESSION_TOKEN })
      }
      if (path.endsWith('/stop')) {
        api.stop.push({ sessionId: body.sessionId, keepalive: init.keepalive === true })
        return json(200, { stopped: true, alreadyEnded: false })
      }
      api.other.push(path)
      return json(404, {})
    }
    const states = []
    const controller = new AvatarController({
      createSession: () => new service.AvatarSession({ loadSdk: fakeLoadSdk, startTimeoutMs }),
    })
    controller.subscribe(() => states.push(controller.getSnapshot().status))
    const run = (fn) => withFetch(fake, fn)
    return { controller, api, states, run, video: makeVideo() }
  }
  const reset = () => {
    sessions.length = 0
    sdkBehavior = {}
  }
  const status = (r) => r.controller.getSnapshot().status
  const snap = (r) => r.controller.getSnapshot()

  await check('creating the controller starts nothing (Strict Mode cannot create a session)', async () => {
    reset()
    const r = rig()
    await r.run(async () => { r.controller.shutdown(); r.controller.shutdown() })
    assert.equal(r.api.token + r.api.stop.length, 0)
    assert.equal(sessions.length, 0)
    assert.equal(status(r), 'IDLE')
  })
  await check('Strict Mode mount/unmount/mount, then Start: exactly one SDK session', async () => {
    reset()
    const r = rig()
    await r.run(async () => {
      r.controller.shutdown()
      r.controller.shutdown()
      await r.controller.start(r.video)
    })
    assert.equal(sessions.length, 1)
    assert.equal(status(r), 'CONNECTED')
  })
  await check('happy path: token -> SDK session with that token -> start() once -> video attached; no server-side start', async () => {
    reset()
    const r = rig()
    await r.run(() => r.controller.start(r.video))
    assert.deepEqual(r.states, ['CONNECTING', 'CONNECTED'])
    assert.equal(r.api.token, 1)
    assert.equal(sessions.length, 1)
    const s = sessions[0]
    assert.equal(s.token, FAKE_SESSION_TOKEN, 'the SDK is given the session token from the server')
    assert.equal(s.startCalls, 1)
    assert.deepEqual(s.attached, [r.video], 'the SDK attaches its stream to the existing video element')
    assert.equal(r.api.stop.length, 0)
    assert.deepEqual(r.api.other, [], 'no other API request, in particular no /start')
    assert.equal(snap(r).error, null)
  })
  await check('SDK config: voice chat starts muted, no auto keep-alive; the SDK mic capture is released (voiceChat.stop)', async () => {
    reset()
    const r = rig()
    await r.run(() => r.controller.start(r.video))
    assert.deepEqual(sessions[0].config, { voiceChat: { defaultMuted: true }, autoKeepAlive: false })
    assert.equal(sessions[0].voiceChatStops, 1)
  })
  await check('the video is attached when the stream becomes ready, even if that is after start() resolves', async () => {
    reset()
    sdkBehavior = { ready: 'after' }
    const r = rig()
    await r.run(() => r.controller.start(r.video))
    assert.equal(status(r), 'CONNECTED')
    assert.equal(sessions[0].attached.length, 1)
  })
  await check('Start is ignored while CONNECTING and while CONNECTED: only one SDK session is ever created', async () => {
    reset()
    const r = rig({ tokenDelay: 20 })
    await r.run(async () => {
      const first = r.controller.start(r.video)
      await r.controller.start(r.video)
      await r.controller.start(r.video)
      await first
      await r.controller.start(r.video)
    })
    assert.equal(r.api.token, 1)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].startCalls, 1)
    assert.equal(status(r), 'CONNECTED')
  })
  await check('Stop: CONNECTED -> DISCONNECTING -> IDLE; SDK stop() once, listeners removed, video detached', async () => {
    reset()
    const r = rig()
    await r.run(async () => {
      await r.controller.start(r.video)
      await r.controller.stop()
      await r.controller.stop()
    })
    assert.deepEqual(r.states, ['CONNECTING', 'CONNECTED', 'DISCONNECTING', 'IDLE'])
    assert.equal(sessions[0].stopped, 1)
    assert.equal(r.video.srcObject, null)
    assert.equal(r.video.paused, true)
    assert.equal(sessions[0].eventNames().length, 0, 'every listener removed')
    assert.equal(r.api.stop.length, 0, 'the SDK stops its own session; the server stop is only a safety net')
    assert.equal(snap(r).notice, null, 'a user-initiated stop is not "session ended"')
  })
  await check('after Stop, Start creates a fresh session (new token, new SDK session)', async () => {
    reset()
    const r = rig()
    await r.run(async () => {
      await r.controller.start(r.video)
      await r.controller.stop()
      await r.controller.start(r.video)
    })
    assert.equal(r.api.token, 2)
    assert.equal(sessions.length, 2)
    assert.notEqual(sessions[0], sessions[1])
    assert.equal(sessions[0].startCalls + sessions[1].startCalls, 2)
    assert.equal(status(r), 'CONNECTED')
  })
  await check('token failure -> ERROR with the server message, no SDK session, Start works again', async () => {
    reset()
    const r = rig({ tokenFails: true })
    await r.run(() => r.controller.start(r.video))
    assert.equal(status(r), 'ERROR')
    assert.match(snap(r).error, /LiveAvatar is unavailable/)
    assert.equal(sessions.length, 0)
    assert.equal(r.api.stop.length, 0, 'no session existed to stop')
    await r.run(() => r.controller.start(r.video))
    assert.equal(r.api.token, 2)
  })
  await check('SDK start() failure -> ERROR with a safe message (token redacted), listeners removed, retry gives a fresh session', async () => {
    reset()
    sdkBehavior = { start: 'fail' }
    const r = rig()
    await r.run(() => r.controller.start(r.video))
    assert.equal(status(r), 'ERROR')
    assert.match(snap(r).error, /could not be started/)
    assert.ok(!snap(r).error.includes(FAKE_SESSION_TOKEN), 'the token is never shown')
    assert.equal(sessions[0].eventNames().length, 0)
    assert.equal(r.api.stop.length, 0, 'the SDK already cleaned up a failed start')
    sdkBehavior = {}
    await r.run(() => r.controller.start(r.video))
    assert.equal(status(r), 'CONNECTED')
    assert.equal(sessions.length, 2)
    assert.equal(r.api.token, 2)
  })
  await check('start() that never settles (event WebSocket never opens) -> ERROR after the timeout, server stop requested once', async () => {
    reset()
    sdkBehavior = { start: 'hang' }
    const r = rig({ startTimeoutMs: 40 })
    await r.run(() => r.controller.start(r.video))
    assert.equal(status(r), 'ERROR')
    assert.match(snap(r).error, /took too long/)
    assert.deepEqual(r.api.stop.map((s) => s.sessionId), ['00000000-0000-4000-8000-000000000001'])
    assert.equal(sessions[0].eventNames().length, 0)
  })
  await check('a hung start() that finishes late is stopped through the SDK and cannot change the UI', async () => {
    reset()
    sdkBehavior = { start: 'hang' }
    const r = rig({ startTimeoutMs: 30 })
    await r.run(() => r.controller.start(r.video))
    assert.equal(status(r), 'ERROR')
    sessions[0].finishStart()
    await sleep(10)
    assert.equal(sessions[0].stopped, 1, 'late session shut down through the SDK')
    assert.equal(status(r), 'ERROR')
  })
  await check('start() ok but the stream never becomes ready -> ERROR (not stuck CONNECTING); connected session stopped via the SDK', async () => {
    reset()
    sdkBehavior = { ready: 'never' }
    const r = rig({ startTimeoutMs: 40 })
    await r.run(() => r.controller.start(r.video))
    assert.equal(status(r), 'ERROR')
    assert.equal(sessions[0].stopped, 1)
    assert.equal(r.api.stop.length, 0)
  })
  await check('the connection closing while starting -> ERROR, cleaned up', async () => {
    reset()
    sdkBehavior = { start: 'hang' }
    const r = rig({ startTimeoutMs: 500 })
    await r.run(async () => {
      const starting = r.controller.start(r.video)
      await sleep(15)
      sessions[0].end(SessionDisconnectReason.UNKNOWN_REASON)
      await starting
    })
    assert.equal(status(r), 'ERROR')
    assert.match(snap(r).error, /closed before the video started/)
    assert.equal(sessions[0].eventNames().length, 0)
  })
  await check('Stop while the token request is in flight cancels the attempt; no SDK session is ever created', async () => {
    reset()
    const r = rig({ tokenDelay: 40 })
    await r.run(async () => {
      const starting = r.controller.start(r.video)
      await sleep(5)
      assert.equal(status(r), 'CONNECTING')
      await r.controller.stop()
      assert.equal(status(r), 'IDLE')
      await starting
      await sleep(60)
    })
    assert.equal(status(r), 'IDLE')
    assert.equal(sessions.length, 0)
  })
  await check('Stop while the SDK is still starting (it cannot stop that itself) -> IDLE and the server ends the session once', async () => {
    reset()
    sdkBehavior = { start: 'hang' }
    const r = rig({ startTimeoutMs: 500 })
    await r.run(async () => {
      const starting = r.controller.start(r.video)
      await sleep(15)
      assert.equal(status(r), 'CONNECTING')
      await r.controller.stop()
      await starting
    })
    assert.equal(status(r), 'IDLE')
    assert.equal(snap(r).error, null)
    assert.equal(r.api.stop.length, 1)
    assert.equal(sessions[0].eventNames().length, 0)
  })
  await check('Start with no video element -> ERROR, no requests, no SDK session', async () => {
    reset()
    const r = rig()
    await r.run(() => r.controller.start(null))
    assert.equal(status(r), 'ERROR')
    assert.equal(snap(r).error, VIDEO_NOT_READY_MESSAGE)
    assert.equal(r.api.token, 0)
    assert.equal(sessions.length, 0)
  })
  await check('session ended by the server (e.g. Sandbox timeout) -> IDLE with a notice, resources released, no stop request needed', async () => {
    reset()
    const r = rig()
    await r.run(async () => {
      await r.controller.start(r.video)
      sessions[0].end(SessionDisconnectReason.SERVER_INITIATED)
      await sleep(10)
    })
    assert.deepEqual(r.states, ['CONNECTING', 'CONNECTED', 'DISCONNECTING', 'IDLE'])
    assert.equal(snap(r).notice, SESSION_ENDED_NOTICE)
    assert.equal(snap(r).error, null)
    assert.equal(r.video.srcObject, null)
    assert.equal(sessions[0].eventNames().length, 0)
    assert.equal(r.api.stop.length, 0)
    await r.run(() => r.controller.start(r.video))
    assert.equal(status(r), 'CONNECTED', 'a new session can be started afterwards')
    assert.equal(sessions.length, 2)
    assert.equal(snap(r).notice, null)
  })
  await check('a lost connection (unknown reason) is handled the same way', async () => {
    reset()
    const r = rig()
    await r.run(async () => {
      await r.controller.start(r.video)
      sessions[0].end(SessionDisconnectReason.UNKNOWN_REASON)
      await sleep(10)
    })
    assert.equal(status(r), 'IDLE')
    assert.equal(snap(r).notice, SESSION_ENDED_NOTICE)
  })
  await check('unmount (shutdown) stops the SDK session and releases everything; page close also sends a keepalive safety-net stop', async () => {
    reset()
    const a = rig()
    await a.run(async () => {
      await a.controller.start(a.video)
      a.controller.shutdown()
      await sleep(10)
    })
    assert.equal(status(a), 'IDLE')
    assert.equal(sessions[0].stopped, 1)
    assert.equal(sessions[0].eventNames().length, 0)
    assert.equal(a.video.srcObject, null)
    assert.equal(a.api.stop.length, 0)

    const b = rig()
    await b.run(async () => {
      await b.controller.start(b.video)
      b.controller.shutdown({ keepalive: true })
      await sleep(10)
    })
    assert.equal(sessions[1].stopped, 1)
    assert.deepEqual(b.api.stop.map((s) => s.keepalive), [true])
  })
  await check('AvatarSession.dispose is idempotent and sends the safety-net stop only once', async () => {
    reset()
    const calls = []
    await withFetch(async (url) => { calls.push(String(url)); return json(200, {}) }, async () => {
      const session = new service.AvatarSession({ loadSdk: fakeLoadSdk })
      session.setSessionId(FAKE_SESSION_ID)
      await Promise.all([session.dispose(), session.dispose()])
      await session.dispose()
    })
    assert.equal(calls.filter((c) => c.endsWith('/stop')).length, 1)
  })
  await check('a session disposed before its id arrives is still stopped once the id is known', async () => {
    const calls = []
    await withFetch(async (url, init) => { calls.push(JSON.parse(init.body)); return json(200, {}) }, async () => {
      const session = new service.AvatarSession({ loadSdk: fakeLoadSdk })
      await session.dispose()
      session.setSessionId(FAKE_SESSION_ID)
      await sleep(5)
    })
    assert.deepEqual(calls, [{ sessionId: FAKE_SESSION_ID }])
  })
  await check('a failing stop request never throws out of cleanup', async () => {
    await withFetch(async () => { throw new TypeError('offline') }, async () => {
      const session = new service.AvatarSession({ loadSdk: fakeLoadSdk })
      session.setSessionId(FAKE_SESSION_ID)
      await session.dispose()
    })
  })

  /* ------------------------------------------------------------------------ */
  section('8. Dev server: /api route is served by the same handlers (no external calls)')

  await check('vite dev serves /api/liveavatar/* via the real handlers; invalid input fails before any upstream call', async () => {
    const dev = await createServer({ root, logLevel: 'error', server: { host: '127.0.0.1', port: 5399, strictPort: false } })
    try {
      await dev.listen()
      const base = dev.resolvedUrls.local[0].replace(/\/$/, '')
      const origin = new URL(base).origin
      const post = (path, body) => fetch(`${base}/api/liveavatar/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) })

      const stop = await post('stop', { sessionId: 'nope' })
      assert.equal(stop.status, 400)
      assert.equal((await stop.json()).error.code, 'INVALID_SESSION_ID')

      const start = await post('start', { sessionToken: 'nope' })
      assert.equal(start.status, 404, 'the start endpoint no longer exists')

      const get = await fetch(`${base}/api/liveavatar/token`)
      assert.equal(get.status, 405)

      const text = await (await post('stop', { sessionId: 'nope' })).text()
      assert.ok(!/AVATAR_API_KEY|stack|at .*\.ts/.test(text))
    } finally {
      await dev.close()
    }
  })

  /* ------------------------------------------------------------------------ */
  section('9. Secrets, configuration and UI (static checks)')

  const read = (p) => readFileSync(resolve(root, p), 'utf8')
  const walk = (dir) =>
    readdirSync(resolve(root, dir)).flatMap((name) => {
      const full = join(dir, name)
      return statSync(resolve(root, full)).isDirectory() ? walk(full) : [full]
    })
  const sourceFiles = ['src', 'api', 'server'].flatMap(walk).filter((f) => /\.(ts|tsx|css|html)$/.test(f))

  await check('browser code never references the LiveAvatar key, avatar variables, process.env or the LiveAvatar API host', async () => {
    for (const file of walk('src').filter((f) => /\.(ts|tsx)$/.test(f))) {
      const source = read(file)
      assert.ok(!/AVATAR_API_KEY|AVATAR_ID|X-API-KEY|process\.env|api\.liveavatar\.com/.test(source), file)
    }
  })
  await check('browser code does not import server code; server code does not import browser code', async () => {
    for (const file of walk('src').filter((f) => /\.(ts|tsx)$/.test(f))) assert.ok(!/from ['"][./]*\/(server|api)\//.test(read(file)), file)
    for (const file of ['server', 'api'].flatMap(walk)) assert.ok(!/from ['"][./]*\/src\//.test(read(file)), file)
  })
  await check('no secret variable has a VITE_ prefix anywhere (code, example file, or .env names)', async () => {
    for (const file of [...sourceFiles, '.env.example', 'vite.config.ts', 'vite.devApi.ts']) assert.ok(!/VITE_[A-Z_]*(AVATAR|LIVEAVATAR)/.test(read(file)), file)
    const names = read('.env').split(/\r?\n/).map((l) => l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1]).filter(Boolean)
    assert.ok(names.includes('AVATAR_ID') && names.includes('AVATAR_API_KEY'), 'the existing variable names are used')
    assert.ok(!names.some((n) => n.startsWith('VITE_') && /AVATAR/.test(n)))
  })
  await check('only the server reads AVATAR_API_KEY / AVATAR_ID, in one place', async () => {
    const readers = ['api', 'server', 'src', 'vite.config.ts', 'vite.devApi.ts'].flatMap((p) => (p.includes('.') ? [p] : walk(p))).filter((f) => /AVATAR_API_KEY/.test(read(f)))
    assert.ok(readers.length > 0)
    assert.ok(readers.every((f) => /^(server|vite\.devApi)/.test(f.replace(/\\/g, '/'))), readers.join(', '))
  })
  await check('.env and .env.local are git-ignored; .env.example holds names only', async () => {
    const ignore = read('.gitignore').split(/\r?\n/).map((l) => l.trim())
    assert.ok(ignore.includes('.env') && ignore.includes('.env.*') && ignore.includes('*.local'))
    assert.ok(ignore.includes('!.env.example'))
    for (const line of read('.env.example').split(/\r?\n/).filter((l) => /^[A-Za-z_]+=/.test(l))) assert.match(line, /^[A-Za-z_]+=$/, 'no values in the example file')
  })
  await check('the built client bundle does not contain the real LiveAvatar API key (value never printed)', async () => {
    const env = Object.fromEntries(read('.env').split(/\r?\n/).map((l) => l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim().replace(/^["']|["']$/g, '')]))
    const key = env.AVATAR_API_KEY
    assert.ok(key && key.length > 8, 'key present in .env')
    if (!existsSync(resolve(root, 'dist'))) return
    for (const file of walk('dist')) {
      if (!/\.(js|css|html|map|json)$/.test(file)) continue
      assert.ok(!read(file).includes(key), `secret found in ${file}`)
    }
  })
  await check('each api/ file exports a fetch handler and nothing secret', async () => {
    for (const name of ['token', 'stop']) {
      const source = read(`api/liveavatar/${name}.ts`)
      assert.match(source, /export default \{ fetch: handle\w+ \}/)
      assert.ok(!/AVATAR_|process\.env/.test(source))
    }
  })
  await check('avatar panel: static picture removed, real <video> without browser controls, cover fit, Start and Stop controls', async () => {
    const panel = read('src/components/Avatar/AvatarPanel.tsx')
    assert.ok(!/aria-agent|<img/.test(panel), 'static image removed')
    const video = panel.match(/<video[\s\S]*?\/>/)?.[0] ?? ''
    assert.ok(video && !/\bcontrols\b(?!List)/.test(video), 'no controls attribute')
    assert.match(video, /object-cover/)
    // Phase 2B: the video carries the avatar's voice, so it is not hard-coded muted
    // (the session code unmutes it, with a muted fallback and an "Enable sound" button).
    assert.ok(!/\bmuted\b/.test(video), 'the avatar video must not be hard-coded muted')
    assert.match(panel, /Enable sound/)
    assert.match(video, /playsInline/)
    assert.match(video, /absolute inset-0 h-full w-full/)
    assert.match(panel, /Start Avatar/)
    assert.match(panel, /Stop Avatar/)
    assert.match(panel, /disabled=\{isBusy\}/, 'Start is disabled while connecting')
    assert.match(panel, /status === 'ERROR'/)
    assert.match(panel, /data-state=\{state\}/, 'existing animation hook preserved')
    // Phase 2B: the Dashboard owns the one avatar session so ARIA's voice can use it.
    assert.match(read('src/pages/Dashboard.tsx'), /<AvatarPanel avatar=\{avatar\} state=\{avatarState\} voiceTarget=\{voiceTarget\} \/>/)
    assert.ok(!/useLiveAvatar\(/.test(read('src/components/Avatar/AvatarPanel.tsx').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), 'AvatarPanel must not create a second session')
  })
  await check('the chat image used by the header and window is untouched', async () => {
    assert.ok(existsSync(resolve(root, 'src/assets/images/aria-agent.png')))
    assert.match(read('src/components/Chat/ChatHeader.tsx'), /aria-agent\.png/)
  })
  await check('audio goes out only through the SDK (no custom WebSocket, no hand-written speak frames, no ws_url handling)', async () => {
    for (const file of ['src/services/liveAvatarService.ts', 'src/services/liveAvatarController.ts', 'src/hooks/useLiveAvatar.ts', 'server/liveavatar/liveAvatarApi.ts']) {
      assert.ok(!/new WebSocket|agent\.speak|agent\.interrupt|ws_url\s*[:=]/.test(read(file).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), file)
    }
    // The server side of the avatar never touches audio.
    assert.ok(!/repeatAudio|PCM/.test(read('server/liveavatar/liveAvatarApi.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')))
  })
  await check('official SDK is used: the app imports @heygen/liveavatar-web-sdk, creates LiveAvatarSession, calls start(), attaches via the SDK', async () => {
    const source = read('src/services/liveAvatarService.ts')
    assert.match(source, /import\('@heygen\/liveavatar-web-sdk'\)/)
    assert.match(source, /new sdk\.LiveAvatarSession\(sessionToken,/)
    assert.match(source, /session\.start\(\)/)
    assert.match(source, /SessionEvent\.SESSION_STREAM_READY/)
    assert.match(source, /SessionEvent\.SESSION_DISCONNECTED/)
    assert.match(source, /session\.attach\(video\)/)
    assert.match(source, /voiceChat: \{ defaultMuted: true \}/)
    assert.match(source, /removeAllListeners\(\)/)
  })
  await check('no direct livekit-client use anywhere in app code, and it is not a direct dependency', async () => {
    for (const file of [...sourceFiles, 'vite.config.ts', 'vite.devApi.ts']) assert.ok(!/livekit-client/.test(read(file)), file)
    const pkg = JSON.parse(read('package.json'))
    assert.ok(pkg.dependencies['@heygen/liveavatar-web-sdk'], 'the SDK is a dependency')
    assert.ok(!('livekit-client' in (pkg.dependencies ?? {})) && !('livekit-client' in (pkg.devDependencies ?? {})))
  })
  await check('no session-start request or custom WebSocket anywhere in our code (client or server)', async () => {
    const strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
    for (const file of [...sourceFiles, 'vite.devApi.ts']) {
      const code = strip(read(file))
      assert.ok(!/sessions\/start|liveavatar\/start|requestStartSession/.test(code), `${file}: start call`)
      // (The speech-recognition hook has an unrelated startSession; only avatar and server code is checked for it.)
      if (/avatar|server|api/i.test(file)) assert.ok(!/\bstartSession\b/.test(code), `${file}: startSession`)
      assert.ok(!/new WebSocket|WebSocket\(/.test(code), `${file}: custom WebSocket`)
    }
  })
  await check('the installed SDK exposes everything the app relies on (real package, no network)', async () => {
    const { LiveAvatarSession } = realSdk
    for (const method of ['start', 'stop', 'attach', 'on', 'removeAllListeners', 'keepAlive', 'repeatAudio', 'interrupt']) {
      assert.equal(typeof LiveAvatarSession.prototype[method], 'function', method)
    }
    for (const getter of ['state', 'voiceChat', 'sessionId']) assert.ok(getter in LiveAvatarSession.prototype, getter)
    assert.ok('SESSION_STREAM_READY' in realSdk.SessionEvent && 'SESSION_DISCONNECTED' in realSdk.SessionEvent)
    for (const state of ['CONNECTING', 'CONNECTED', 'DISCONNECTING', 'DISCONNECTED']) assert.ok(state in realSdk.SessionState, state)
    assert.ok('SESSION_START_FAILED' in realSdk.SessionDisconnectReason)
  })
  await check('no request was ever attempted to an external address during these checks', async () => {
    assert.deepEqual(blockedRequests, [])
  })
} finally {
  restoreConsole()
  await vite.close()
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('\nFailures:')
  failures.forEach((f) => console.log(`  - ${f}`))
  process.exit(1)
}
