import {
  type AvatarAudioChannelStatus,
  AvatarAudioError,
  AvatarCancelledError,
  AvatarError,
  AvatarSession,
  requestSessionToken,
  type AvatarSpeechEvent,
  type AvatarStatus,
  type DisposeOptions,
} from './liveAvatarService'

/**
 * The live avatar state machine, independent of React so it can be tested
 * without a DOM. `useLiveAvatar` is a thin wrapper around it.
 *
 *   IDLE -> CONNECTING -> CONNECTED -> DISCONNECTING -> IDLE
 *                  \-> ERROR   (start or connection failed; `start` makes a fresh session)
 *
 * CONNECTING covers: token request -> SDK `LiveAvatarSession.start()` -> video
 * attached. The SDK, not this class, starts the session and owns the LiveKit and
 * event-WebSocket connections.
 *
 * Rules:
 *  - one session at a time: `start` is ignored unless the status is IDLE or ERROR;
 *  - nothing starts automatically (so React Strict Mode cannot create sessions);
 *  - every attempt owns its own AvatarSession, and a cancelled attempt can never
 *    change the state of a later one;
 *  - a failed or cancelled attempt always releases its SDK session and listeners.
 */

export interface AvatarSnapshot {
  status: AvatarStatus
  /** Set while the status is ERROR. */
  error: string | null
  /** A non-error message, such as a Sandbox session ending on its own. */
  notice: string | null
  /** True while the browser blocks audible playback of the avatar video (until the user enables sound). */
  audioBlocked: boolean
  /**
   * Whether ARIA's voice can be sent to the avatar, checked when the session became
   * CONNECTED: `unknown` until then, `unavailable` when the SDK has no open event
   * WebSocket (CONNECTED does not guarantee one). ARIA then speaks through the browser.
   */
  audioChannel: 'unknown' | 'available' | 'unavailable'
}

export const SESSION_ENDED_NOTICE =
  'The avatar session ended (Sandbox sessions last about a minute) or the connection was lost. Start the avatar again for a new session.'
export const VIDEO_NOT_READY_MESSAGE = 'The avatar view is not ready yet. Please try again.'
const GENERIC_START_FAILURE = 'The avatar could not be started. Please try again.'

export interface AvatarControllerDependencies {
  createSession: () => AvatarSession
  requestSessionToken: typeof requestSessionToken
}

export class AvatarController {
  private snapshot: AvatarSnapshot = { status: 'IDLE', error: null, notice: null, audioBlocked: false, audioChannel: 'unknown' }
  private readonly listeners = new Set<() => void>()
  private readonly speechListeners = new Set<(event: AvatarSpeechEvent) => void>()
  private session: AvatarSession | null = null
  /** Incremented whenever the current attempt is cancelled or finished. */
  private attempt = 0
  private readonly deps: AvatarControllerDependencies

  constructor(deps: Partial<AvatarControllerDependencies> = {}) {
    this.deps = {
      createSession: () => new AvatarSession(),
      requestSessionToken,
      ...deps,
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): AvatarSnapshot => this.snapshot

  private update(next: Partial<AvatarSnapshot>): void {
    const merged = { ...this.snapshot, ...next }
    // The flag belongs to one live session. (It can be set while CONNECTING: the browser
    // is asked to play the video as soon as the stream arrives.)
    if (merged.status !== 'CONNECTING' && merged.status !== 'CONNECTED') merged.audioBlocked = false
    if (merged.status !== 'CONNECTED') merged.audioChannel = 'unknown'
    if (
      merged.status === this.snapshot.status &&
      merged.error === this.snapshot.error &&
      merged.notice === this.snapshot.notice &&
      merged.audioBlocked === this.snapshot.audioBlocked &&
      merged.audioChannel === this.snapshot.audioChannel
    ) {
      return
    }
    this.snapshot = merged
    this.listeners.forEach((listener) => listener())
  }

  /** Starts a fresh session and renders it into `video`. Ignored unless IDLE or ERROR. */
  async start(video: HTMLVideoElement | null): Promise<void> {
    const { status } = this.snapshot
    if (status !== 'IDLE' && status !== 'ERROR') return

    if (!video) {
      this.update({ status: 'ERROR', error: VIDEO_NOT_READY_MESSAGE, notice: null })
      return
    }

    const attempt = ++this.attempt
    const session = this.deps.createSession()
    this.session = session
    const isCurrent = () => this.attempt === attempt && this.session === session

    this.update({ status: 'CONNECTING', error: null, notice: null })

    session.onSpeech = (event) => {
      if (isCurrent()) this.speechListeners.forEach((listener) => listener(event))
    }
    session.onAudioBlocked = (blocked) => {
      if (isCurrent()) this.update({ audioBlocked: blocked })
    }

    try {
      const { sessionId, sessionToken } = await this.deps.requestSessionToken(session.signal)
      session.setSessionId(sessionId)
      // A response can arrive just as the attempt is cancelled: never go on to start it.
      if (!isCurrent()) throw new AvatarCancelledError()

      // The SDK starts the session with this token and attaches the video when it is ready.
      await session.start(sessionToken, video, () => {
        // The avatar or the connection went away after we were connected.
        if (!isCurrent() || this.snapshot.status !== 'CONNECTED') return
        this.attempt++
        this.session = null
        this.update({ status: 'DISCONNECTING', notice: SESSION_ENDED_NOTICE })
        void session.dispose().finally(() => this.update({ status: 'IDLE' }))
      })

      if (!isCurrent()) {
        await session.dispose()
        return
      }
      // CONNECTED does not mean audio can be sent: look at the audio channel once, now,
      // so a missing WebSocket is visible immediately instead of at the first reply.
      const channel = session.getAudioChannelStatus()
      if (channel.available) {
        console.info('[avatar] connected; the audio channel is available')
      } else {
        console.warn(`[avatar] connected, but the audio channel is unavailable (${channel.reason}). ARIA will speak through the browser.`)
      }
      this.update({ status: 'CONNECTED', audioChannel: channel.available ? 'available' : 'unavailable' })
    } catch (failure) {
      // Always release whatever this attempt created, including the server-side session.
      await session.dispose()
      if (!isCurrent() || failure instanceof AvatarCancelledError) return

      this.session = null
      this.update({
        status: 'ERROR',
        error: failure instanceof AvatarError ? failure.message : GENERIC_START_FAILURE,
        notice: null,
      })
    }
  }

  /** Listens to the avatar's own speech events (`started` / `ended`) for the current session. */
  subscribeSpeech = (listener: (event: AvatarSpeechEvent) => void): (() => void) => {
    this.speechListeners.add(listener)
    return () => {
      this.speechListeners.delete(listener)
    }
  }

  /** Whether audio can be sent to the avatar right now (never throws, never sends). */
  getAudioChannelStatus = (): AvatarAudioChannelStatus => {
    const session = this.session
    if (!session || this.snapshot.status !== 'CONNECTED') {
      return {
        available: false,
        code: 'AVATAR_AUDIO_CHANNEL_UNAVAILABLE',
        reason: session ? 'NOT_CONNECTED' : 'NO_SESSION',
        message: 'The avatar is not connected.',
      }
    }
    return session.getAudioChannelStatus()
  }

  /**
   * Sends one complete utterance (Base64 PCM 16-bit / 24 kHz / mono) through the
   * existing session. Rejects with AvatarAudioError when it cannot be sent.
   */
  async speakAudio(base64Pcm: string, signal?: AbortSignal): Promise<void> {
    const session = this.session
    if (!session || this.snapshot.status !== 'CONNECTED') {
      throw new AvatarAudioError('NOT_CONNECTED', 'The avatar is not connected. Start the avatar to hear ARIA speak.')
    }
    await session.speakAudio(base64Pcm, signal)
  }

  /** Stops the utterance in progress. Throws AvatarAudioError when the avatar cannot be reached. */
  interrupt(): void {
    const session = this.session
    if (!session || this.snapshot.status !== 'CONNECTED') {
      throw new AvatarAudioError('NOT_CONNECTED', 'The avatar is not connected.')
    }
    session.interrupt()
  }

  /** Turns the avatar's sound on. Call it from a click: browsers only allow that after a user gesture. */
  async enableAudio(): Promise<void> {
    await this.session?.ensureAudible()
  }

  /** Ends the session (or cancels one that is still connecting). */
  async stop(): Promise<void> {
    const { status } = this.snapshot
    if (status === 'DISCONNECTING') return

    if (status === 'IDLE' || status === 'ERROR') {
      this.update({ status: 'IDLE', error: null, notice: null })
      return
    }

    this.attempt++
    const session = this.session
    this.session = null
    this.update({ status: 'DISCONNECTING', error: null, notice: null })
    try {
      await session?.dispose()
    } finally {
      this.update({ status: 'IDLE' })
    }
  }

  /**
   * For unmount and page close: cancels everything and releases the session
   * without a visible DISCONNECTING phase. The controller stays reusable, which
   * matters because React Strict Mode unmounts and remounts once in development.
   */
  shutdown(options: DisposeOptions = {}): void {
    this.attempt++
    const session = this.session
    this.session = null
    this.update({ status: 'IDLE', error: null, notice: null })
    void session?.dispose(options)
  }
}
