import { readApiKey, readAvatarId } from './config.js'
import { HttpError, errorResponse, guardRequest, isUuid, jsonResponse, readJsonObject } from './http.js'
import { createSessionToken, stopSession } from './liveAvatarApi.js'

/**
 * Request handlers for the LiveAvatar serverless endpoints:
 *
 *   POST /api/liveavatar/token  -> { sessionId, sessionToken }
 *   POST /api/liveavatar/stop   { sessionId } -> { stopped: true }
 *
 * There is deliberately NO session-start endpoint. The browser hands the session
 * token to the official LiveAvatar Web SDK, and `LiveAvatarSession.start()` calls
 * LiveAvatar's start endpoint itself. Starting on the server as well would create
 * a second start for the same token.
 *
 * `/stop` is only a safety net for cases where the SDK cannot stop the session
 * itself (it can only stop a fully CONNECTED session, and a closing tab cannot
 * wait for it). Normal disconnects go through `LiveAvatarSession.stop()`.
 *
 * The LiveAvatar API key is read here, on the server, and never leaves it. The
 * avatar ID comes from the server environment, never from the request.
 *
 * `createHandlers` takes the environment and `fetch` so tests can run the
 * handlers against mocks without any network access.
 */

type Env = Record<string, string | undefined>
type Handler = (request: Request) => Promise<Response>

export interface HandlerDependencies {
  env?: Env
  fetcher?: typeof fetch
}

/** Turns any failure into a safe JSON error. Only the error code is logged. */
function safely(name: string, run: Handler): Handler {
  return async (request) => {
    try {
      return await run(request)
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status >= 500) console.warn(`[liveavatar] ${name} failed: ${error.code}`)
        return errorResponse(error, error.status === 405 ? { Allow: 'POST' } : {})
      }
      console.error(`[liveavatar] ${name} failed unexpectedly`)
      return errorResponse(new HttpError(500, 'INTERNAL_ERROR', 'Something went wrong while handling the avatar request.'))
    }
  }
}

export function createHandlers({ env = process.env, fetcher = fetch }: HandlerDependencies = {}) {
  /** Creates a LITE + Sandbox session token for the preset avatar. The SDK starts the session with it. */
  const createToken: Handler = safely('token', async (request) => {
    guardRequest(request, 'POST')
    await readJsonObject(request) // validates the body; nothing in it is used

    const apiKey = readApiKey(env)
    const avatarId = readAvatarId(env)
    const { sessionId, sessionToken } = await createSessionToken(apiKey, avatarId, fetcher)
    return jsonResponse(200, { sessionId, sessionToken })
  })

  /** Safety-net stop. Stopping a session that has already ended is not an error. */
  const stop: Handler = safely('stop', async (request) => {
    guardRequest(request, 'POST')
    const body = await readJsonObject(request)
    if (!isUuid(body.sessionId)) {
      throw new HttpError(400, 'INVALID_SESSION_ID', 'A valid sessionId is required.')
    }

    const apiKey = readApiKey(env)
    const { alreadyEnded } = await stopSession(apiKey, body.sessionId, fetcher)
    return jsonResponse(200, { stopped: true, alreadyEnded })
  })

  return { createToken, stop }
}

const defaultHandlers = createHandlers()

export const handleCreateToken = defaultHandlers.createToken
export const handleStop = defaultHandlers.stop
