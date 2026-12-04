/**
 * Browser side of the LiveAvatar (LITE, Sandbox) integration: the avatar's video
 * (Phase 1) and, from Phase 2B, the audio ARIA speaks through it.
 *
 * Workflow (the API key never reaches the browser):
 *   1. POST /api/liveavatar/token -> sessionId + sessionToken   (our Vercel function)
 *   2. new LiveAvatarSession(sessionToken, config)              (official Web SDK)
 *   3. session.start()  - the SDK calls LiveAvatar's start endpoint, joins the
 *      LiveKit room and opens the session event WebSocket itself
 *   4. SESSION_STREAM_READY -> session.attach(video)            (the SDK renders the stream)
 *   5. session.repeatAudio(base64Pcm) / session.interrupt()     (Phase 2B: Gemini voice)
 *   6. session.stop()   on Stop, unmount or page close
 *
 * Our code never calls `/v1/sessions/start`, never touches LiveKit directly and
 * never opens a WebSocket: those belong to the SDK. Audio goes out only through
 * the SDK's own `repeatAudio()`, which chunks it and sends `agent.speak_end`.
 */

import type { LiveAvatarSession as SdkSession, SessionDisconnectReason } from '@heygen/liveavatar-web-sdk'

export type AvatarStatus = 'IDLE' | 'CONNECTING' | 'CONNECTED' | 'DISCONNECTING' | 'ERROR'

const API_BASE = '/api/liveavatar'
/**
 * Upper bound for `session.start()` plus the first video frames. The SDK's own
 * event-WebSocket handshake can never fail (its promise only resolves), so
 * without this a bad handshake would leave the UI connecting forever.
 */
const START_TIMEOUT_MS = 45_000

/** An operation was cancelled because the session was stopped. Not an error to show. */
export class AvatarCancelledError extends Error {
  constructor() {
    super('The avatar session was cancelled.')
    this.name = 'AvatarCancelledError'
  }
}

/** An error with a message that is safe and useful to show in the UI. */
export class AvatarError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AvatarError'
  }
}

export type AvatarAudioErrorCode =
  | 'NO_SESSION'
  | 'NOT_CONNECTED'
  | 'SDK_INCOMPATIBLE'
  | 'NO_WEBSOCKET'
  | 'WEBSOCKET_NOT_READY'
  | 'AUTOPLAY_BLOCKED'
  | 'SEND_FAILED'
  | 'INTERRUPT_FAILED'

/** The avatar cannot take audio right now. The message is safe and useful to show in the UI. */
export class AvatarAudioError extends Error {
  readonly code: AvatarAudioErrorCode

  constructor(code: AvatarAudioErrorCode, message: string) {
    super(message)
    this.name = 'AvatarAudioError'
    this.code = code
  }
}

/**
 * Whether audio can be sent to the avatar right now, as a value rather than an
 * exception. `code` is the same for every cause; `reason` says which one.
 */
export type AvatarAudioChannelStatus =
  | { available: true }
  | { available: false; code: 'AVATAR_AUDIO_CHANNEL_UNAVAILABLE'; reason: AvatarAudioErrorCode; message: string }

/** Reported by the avatar (`avatar.speak_started` / `avatar.speak_ended`). */
export type AvatarSpeechEvent = 'started' | 'ended'

/**
 * The SDK has no "ready for commands" event (the server's `session.state_updated:
 * connected` frame is not surfaced) and `CONNECTED` does not guarantee the audio
 * channel works. Audio is therefore never sent sooner than this after `start()`
 * resolved. This is a heuristic, not a guarantee; in practice generating the
 * reply and its audio takes much longer.
 */
const AUDIO_WARMUP_MS = 500
/** `WebSocket.OPEN`. */
const WEBSOCKET_OPEN = 1
const SOCKET_STATE_NAMES = ['connecting', 'open', 'closing', 'closed']

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Cancelled.', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Cancelled.', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/* -------------------------------------------------------------------------- */
/* Serverless API calls (token and safety-net stop only)                      */
/* -------------------------------------------------------------------------- */

interface PostOptions {
  signal?: AbortSignal
  /** Lets the request finish while the page is closing. */
  keepalive?: boolean
}

async function post(path: string, body: unknown, { signal, keepalive }: PostOptions = {}): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      keepalive,
    })
  } catch {
    if (signal?.aborted) throw new AvatarCancelledError()
    throw new AvatarError('Could not reach the avatar service. Check your connection and try again.')
  }

  let json: unknown = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  const record = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : null

  if (!response.ok) {
    const error = record?.error
    const message =
      typeof error === 'object' && error !== null && typeof (error as Record<string, unknown>).message === 'string'
        ? ((error as Record<string, unknown>).message as string)
        : `The avatar service is unavailable (HTTP ${response.status}).`
    throw new AvatarError(message)
  }
  if (!record) throw new AvatarError('The avatar service returned an unexpected response.')
  return record
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0

export async function requestSessionToken(signal: AbortSignal): Promise<{ sessionId: string; sessionToken: string }> {
  const data = await post('token', {}, { signal })
  if (!isNonEmptyString(data.sessionId) || !isNonEmptyString(data.sessionToken)) {
    throw new AvatarError('The avatar service returned an unexpected token response.')
  }
  return { sessionId: data.sessionId, sessionToken: data.sessionToken }
}

/* -------------------------------------------------------------------------- */
/* One avatar session                                                         */
/* -------------------------------------------------------------------------- */

export interface DisposeOptions {
  /** Use when the page is closing so the safety-net stop request is not cancelled. */
  keepalive?: boolean
}

type SdkModule = typeof import('@heygen/liveavatar-web-sdk')

export interface AvatarSessionOptions {
  /** Replaces the dynamic import of the SDK (used by tests). */
  loadSdk?: () => Promise<SdkModule>
  startTimeoutMs?: number
}

/** Removes anything that looks like a token from a message and bounds its length. */
function safeDetail(message: unknown, secrets: readonly string[]): string {
  if (typeof message !== 'string') return ''
  let cleaned = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  for (const secret of secrets) {
    if (secret) cleaned = cleaned.split(secret).join('[redacted]')
  }
  return cleaned.slice(0, 160)
}

/**
 * Owns everything created for one session attempt: the abortable token request,
 * the SDK `LiveAvatarSession`, its event listeners and the video element
 * attachment. `dispose()` is safe to call at any point and any number of times.
 *
 * Known SDK behaviours this class works around (not bypasses):
 *  - `LiveAvatarSession.stop()` does nothing unless the session is CONNECTED, so a
 *    session that is still starting is stopped through the server's safety-net
 *    `/stop` endpoint instead, and via `stop()` if `start()` finishes late.
 *  - The SDK always opens the microphone while starting (even with
 *    `defaultMuted`). ARIA does its own speech recognition and the LITE avatar
 *    takes audio as events rather than from a microphone, so the SDK's voice
 *    chat is released with its own `voiceChat.stop()` as soon as the session is up.
 */
export class AvatarSession {
  /** Aborts the token request when the session is disposed. */
  private readonly abort = new AbortController()
  private readonly loadSdk: () => Promise<SdkModule>
  private readonly startTimeoutMs: number
  private sdk: SdkModule | null = null
  private session: SdkSession | null = null
  private sessionId: string | null = null
  private videoElement: HTMLVideoElement | null = null
  private disposed = false
  private serverStopRequested = false
  private cancelWait: ((error: Error) => void) | null = null
  /** When `start()` finished; the audio channel gets AUDIO_WARMUP_MS after this. */
  private connectedAt: number | null = null

  /** Called for `avatar.speak_started` / `avatar.speak_ended`. Set by the controller. */
  onSpeech: ((event: AvatarSpeechEvent) => void) | null = null
  /** Called when the browser blocks (true) or allows (false) audible playback of the video. */
  onAudioBlocked: ((blocked: boolean) => void) | null = null

  constructor({ loadSdk = () => import('@heygen/liveavatar-web-sdk'), startTimeoutMs = START_TIMEOUT_MS }: AvatarSessionOptions = {}) {
    this.loadSdk = loadSdk
    this.startTimeoutMs = startTimeoutMs
  }

  get signal(): AbortSignal {
    return this.abort.signal
  }

  /** Records the session ID as soon as it is known so the session can always be stopped. */
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId
    // Disposed while the token request was in flight: stop it now.
    if (this.disposed) void this.requestServerStop()
  }

  /**
   * Starts the session through the SDK and resolves once the avatar's video is
   * attached to `video`. `onEnded` fires if the session ends later (for example
   * when a Sandbox session expires or the connection is lost).
   */
  async start(sessionToken: string, video: HTMLVideoElement, onEnded: () => void): Promise<void> {
    // Loaded on demand so the SDK (and LiveKit) are not part of the initial page load.
    const sdk = await this.loadSdk()
    this.assertActive()

    this.sdk = sdk
    this.videoElement = video

    const session = new sdk.LiveAvatarSession(sessionToken, {
      // ARIA has its own speech input; the SDK's voice chat must start muted.
      voiceChat: { defaultMuted: true },
      // Keep-alive is not needed for Phase 1 (short Sandbox sessions, no idle sessions).
      autoKeepAlive: false,
    })
    this.session = session

    let ready!: { resolve: () => void; reject: (error: Error) => void }
    const streamReady = new Promise<void>((resolve, reject) => {
      ready = { resolve, reject }
    })
    this.cancelWait = (error) => ready.reject(error)

    session.on(sdk.SessionEvent.SESSION_STREAM_READY, () => {
      try {
        // The SDK attaches its video and audio tracks to this element itself.
        session.attach(video)
        // The avatar's voice comes through this element: it must not stay muted.
        void this.ensureAudible()
        ready.resolve()
      } catch {
        ready.reject(new AvatarError('The avatar video could not be displayed. Please try again.'))
      }
    })

    session.on(sdk.SessionEvent.SESSION_DISCONNECTED, (reason: SessionDisconnectReason) => {
      // Our own stop, or a session we have already given up on.
      if (this.disposed || this.session !== session) return
      // The SDK hides why a session ended; its own reason code is all there is (no tokens in it).
      console.warn(`[avatar] session disconnected (reason: ${String(reason)})`)
      if (this.cancelWait) {
        // Still starting. A failed start() rejects with a more specific error of its own.
        if (reason !== sdk.SessionDisconnectReason.SESSION_START_FAILED) {
          ready.reject(new AvatarError('The avatar connection closed before the video started.'))
        }
        return
      }
      onEnded()
    })

    // Speech progress, reported by the avatar over the SDK's event channel.
    session.on(sdk.AgentEventsEnum.AVATAR_SPEAK_STARTED, () => {
      if (!this.disposed) this.onSpeech?.('started')
    })
    session.on(sdk.AgentEventsEnum.AVATAR_SPEAK_ENDED, () => {
      if (!this.disposed) this.onSpeech?.('ended')
    })

    const started = session.start()
    // If start() settles after we have given up, make sure the session does not stay open.
    started.then(
      () => {
        if (this.disposed) void this.stopSdkSession(session)
      },
      () => undefined
    )

    const timer = setTimeout(
      () => ready.reject(new AvatarError('The avatar took too long to connect. Please try again.')),
      this.startTimeoutMs
    )
    try {
      await Promise.all([started, streamReady])
    } catch (failure) {
      if (failure instanceof AvatarError || failure instanceof AvatarCancelledError) throw failure
      const detail = safeDetail(failure instanceof Error ? failure.message : null, [sessionToken])
      throw new AvatarError(detail ? `The avatar session could not be started (${detail}).` : 'The avatar session could not be started. Please try again.')
    } finally {
      clearTimeout(timer)
      this.cancelWait = null
    }
    this.assertActive()

    // The SDK opened the microphone for its voice chat; release it (public SDK call).
    try {
      session.voiceChat.stop()
    } catch {
      // Nothing to release.
    }
    this.connectedAt = Date.now()
  }

  /**
   * Makes the avatar's video element audible and playing. Browsers may refuse
   * audible autoplay without a user gesture: then the video keeps playing muted
   * and `onAudioBlocked(true)` lets the UI offer "Enable sound". Resolves to
   * whether the avatar can now be heard.
   */
  async ensureAudible(): Promise<boolean> {
    const video = this.videoElement
    if (!video) return false
    if (!video.muted && !video.paused) return true

    video.muted = false
    try {
      await video.play()
      this.onAudioBlocked?.(false)
      return true
    } catch (failure) {
      // Stopped while waiting for the first frame: nothing to report.
      if (this.disposed) return false
      const name = failure instanceof Error ? failure.name : 'Error'
      console.warn(`[avatar] The browser blocked audible playback of the avatar video (${name}). The video stays muted until sound is enabled.`)
      video.muted = true
      video.play().catch(() => undefined)
      this.onAudioBlocked?.(true)
      return false
    }
  }

  /**
   * Can audio be sent right now? Never throws and never sends anything. `CONNECTED`
   * alone does not mean yes: the SDK's event WebSocket can be missing (no `ws_url`)
   * or closed while the video still plays.
   */
  getAudioChannelStatus(): AvatarAudioChannelStatus {
    try {
      this.requireAudioChannel()
      return { available: true }
    } catch (failure) {
      if (failure instanceof AvatarAudioError) {
        return { available: false, code: 'AVATAR_AUDIO_CHANNEL_UNAVAILABLE', reason: failure.code, message: failure.message }
      }
      throw failure
    }
  }

  /** Throws unless audio can be sent right now. Reads, but never changes, the SDK's state. */
  private requireAudioChannel(): SdkSession {
    const session = this.session
    const sdk = this.sdk
    if (this.disposed || !session || !sdk) {
      throw new AvatarAudioError('NO_SESSION', 'The avatar is not running. Start the avatar to hear ARIA speak.')
    }
    if (session.state !== sdk.SessionState.CONNECTED) {
      throw new AvatarAudioError('NOT_CONNECTED', 'The avatar is not connected. Start the avatar to hear ARIA speak.')
    }

    // `repeatAudio()` silently drops audio when the SDK's event WebSocket exists but is not
    // open, and throws a vague error when it does not exist. Look at it (read-only) first.
    // The field is `protected` in the SDK's typings; SDK 0.0.20 is pinned, and a changed SDK
    // is reported instead of guessed at.
    if (!('_sessionEventSocket' in session)) {
      throw new AvatarAudioError('SDK_INCOMPATIBLE', 'The installed LiveAvatar SDK is not the expected version, so audio cannot be sent safely.')
    }
    const socket = (session as unknown as { _sessionEventSocket: { readyState: number } | null })._sessionEventSocket
    if (!socket) {
      throw new AvatarAudioError(
        'NO_WEBSOCKET',
        'The avatar session has no audio channel: LiveAvatar did not open its event WebSocket for this session.'
      )
    }
    if (socket.readyState !== WEBSOCKET_OPEN) {
      throw new AvatarAudioError(
        'WEBSOCKET_NOT_READY',
        `The avatar's audio channel is not open (${SOCKET_STATE_NAMES[socket.readyState] ?? 'unknown'}). Try again, or restart the avatar.`
      )
    }
    return session
  }

  /**
   * Sends one complete utterance to the avatar. `base64Pcm` must be Base64 of PCM
   * 16-bit / 24 kHz / mono (see audioProcessor). The SDK chunks it and sends the
   * closing `agent.speak_end` itself. Resolves once the SDK has handed the audio to
   * the open WebSocket; the avatar reports progress through `onSpeech`.
   */
  async speakAudio(base64Pcm: string, signal?: AbortSignal): Promise<void> {
    this.requireAudioChannel()

    if (this.connectedAt !== null) {
      const warmup = this.connectedAt + AUDIO_WARMUP_MS - Date.now()
      if (warmup > 0) await sleep(warmup, signal)
    }

    if (!(await this.ensureAudible())) {
      throw new AvatarAudioError(
        'AUTOPLAY_BLOCKED',
        'Your browser blocked the avatar\'s sound. Click "Enable sound" on the avatar, then use Speak again.'
      )
    }
    if (signal?.aborted) throw new DOMException('Cancelled.', 'AbortError')

    // Checked again right before sending: the socket can close while waiting.
    const session = this.requireAudioChannel()
    try {
      session.repeatAudio(base64Pcm)
    } catch (failure) {
      const detail = safeDetail(failure instanceof Error ? failure.message : null, [])
      console.warn(`[avatar-audio] repeatAudio() threw${detail ? `: ${detail}` : ''}`)
      throw new AvatarAudioError('SEND_FAILED', detail ? `The audio could not be sent to the avatar (${detail}).` : 'The audio could not be sent to the avatar.')
    }
  }

  /** Stops the utterance in progress (clears the avatar's buffered audio). */
  interrupt(): void {
    const session = this.requireAudioChannel()
    try {
      session.interrupt()
    } catch (failure) {
      const detail = safeDetail(failure instanceof Error ? failure.message : null, [])
      throw new AvatarAudioError('INTERRUPT_FAILED', detail ? `The avatar could not be interrupted (${detail}).` : 'The avatar could not be interrupted.')
    }
  }

  /** Stops everything. Idempotent. Never throws. */
  async dispose({ keepalive }: DisposeOptions = {}): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      this.onSpeech = null
      this.onAudioBlocked = null
      this.abort.abort()
      this.cancelWait?.(new AvatarCancelledError())

      const session = this.session
      const sdk = this.sdk
      this.session = null

      if (session && sdk) {
        const state = session.state
        if (state === sdk.SessionState.CONNECTED) {
          // The page is closing: do not rely on the SDK's own stop request finishing.
          if (keepalive) void this.requestServerStop(true)
          await this.stopSdkSession(session)
        } else if (state !== sdk.SessionState.DISCONNECTED && state !== sdk.SessionState.DISCONNECTING) {
          // Still starting: the SDK cannot stop it, so end it from the server.
          await this.requestServerStop(keepalive)
        }
        // Remove our listeners so late SDK events cannot reach the UI.
        session.removeAllListeners()
      } else {
        // No SDK session yet (token request or SDK load in flight).
        await this.requestServerStop(keepalive)
      }
      this.detachVideo()
    }
  }

  private assertActive(): void {
    if (this.disposed) throw new AvatarCancelledError()
  }

  private detachVideo(): void {
    const video = this.videoElement
    this.videoElement = null
    if (!video) return
    video.pause()
    video.srcObject = null
  }

  /** Stops a CONNECTED SDK session (the only state `LiveAvatarSession.stop()` acts on). */
  private async stopSdkSession(session: SdkSession): Promise<void> {
    try {
      await session.stop()
    } catch {
      // Already closed.
    }
    this.detachVideo()
  }

  /** Asks the server to end the session (safety net; best effort, at most once). */
  private async requestServerStop(keepalive = false): Promise<void> {
    if (!this.sessionId || this.serverStopRequested) return
    this.serverStopRequested = true
    try {
      await post('stop', { sessionId: this.sessionId }, { keepalive })
    } catch {
      // The session may already be over; there is nothing more to do from here.
    }
  }
}
