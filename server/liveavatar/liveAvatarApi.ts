import { LIVEAVATAR_API_URL } from './config.js'
import { HttpError } from './http.js'

/**
 * Thin client for the two LiveAvatar REST calls the server makes:
 *   POST /v1/sessions/token   (X-API-KEY)  -> session_id + session_token
 *   POST /v1/sessions/stop    (X-API-KEY)  -> ends the session (safety net)
 *
 * The server does NOT call /v1/sessions/start. The official LiveAvatar Web SDK
 * does that in the browser with the session token.
 *
 * Every call has a timeout, validates the response shape, and turns failures
 * into `HttpError`s whose messages are safe for the browser: no API key, no
 * tokens, and no raw upstream response bodies.
 */

const REQUEST_TIMEOUT_MS = 15_000
const MAX_UPSTREAM_MESSAGE_LENGTH = 200

type Fetcher = typeof fetch

interface CallOptions {
  path: string
  headers: Record<string, string>
  body?: unknown
  /** Strings that must never appear in an error message (the API key, tokens). */
  secrets: readonly string[]
  fetcher: Fetcher
}

/** A short, secret-free description of an upstream error body. */
function upstreamMessage(body: unknown, secrets: readonly string[]): string | null {
  if (typeof body !== 'object' || body === null) return null
  const record = body as Record<string, unknown>

  let message: unknown = record.message
  if (typeof message !== 'string' && Array.isArray(record.detail)) {
    const first: unknown = record.detail[0]
    message = typeof first === 'object' && first !== null ? (first as Record<string, unknown>).msg : undefined
  }
  if (typeof message !== 'string') return null

  let cleaned = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  for (const secret of secrets) {
    if (secret) cleaned = cleaned.split(secret).join('[redacted]')
  }
  return cleaned.slice(0, MAX_UPSTREAM_MESSAGE_LENGTH) || null
}

function toHttpError(status: number, body: unknown, secrets: readonly string[]): HttpError {
  const detail = upstreamMessage(body, secrets)
  const suffix = detail ? ` (${detail})` : ''

  if (status === 401 || status === 403) {
    return new HttpError(502, 'UPSTREAM_AUTH_FAILED', `LiveAvatar rejected the server credentials. Check the AVATAR_API_KEY setting.${suffix}`)
  }
  if (status === 404) {
    return new HttpError(404, 'UPSTREAM_NOT_FOUND', `LiveAvatar could not find the requested resource.${suffix}`)
  }
  if (status === 429) {
    return new HttpError(429, 'UPSTREAM_RATE_LIMITED', 'LiveAvatar is rate limiting requests. Please wait a moment and try again.')
  }
  if (status >= 400 && status < 500) {
    return new HttpError(502, 'UPSTREAM_REJECTED', `LiveAvatar rejected the request (HTTP ${status}).${suffix}`)
  }
  return new HttpError(502, 'UPSTREAM_ERROR', `LiveAvatar is unavailable right now (HTTP ${status}). Please try again.`)
}

/** Sends one POST and returns the parsed JSON body. Throws a safe HttpError on any failure. */
async function send({ path, headers, body, secrets, fetcher }: CallOptions): Promise<unknown> {
  let response: Response
  try {
    response = await fetcher(`${LIVEAVATAR_API_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    throw timedOut
      ? new HttpError(504, 'UPSTREAM_TIMEOUT', 'LiveAvatar did not respond in time. Please try again.')
      : new HttpError(502, 'UPSTREAM_UNREACHABLE', 'Could not reach LiveAvatar. Please try again.')
  }

  let parsed: unknown = null
  try {
    parsed = await response.json()
  } catch {
    parsed = null
  }

  if (!response.ok) throw toHttpError(response.status, parsed, secrets)
  return parsed
}

/** Performs one call and returns the response envelope's `data` object. */
async function call(options: CallOptions): Promise<Record<string, unknown>> {
  const parsed = await send(options)
  const data = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).data : null
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    const detail = upstreamMessage(parsed, options.secrets)
    throw new HttpError(502, 'UPSTREAM_INVALID_RESPONSE', `LiveAvatar returned an unexpected response.${detail ? ` (${detail})` : ''}`)
  }
  return data as Record<string, unknown>
}

const invalid = (what: string) =>
  new HttpError(502, 'UPSTREAM_INVALID_RESPONSE', `LiveAvatar returned an unexpected ${what} response.`)

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/* -------------------------------------------------------------------------- */
/* Operations                                                                 */
/* -------------------------------------------------------------------------- */

export interface CreatedToken {
  sessionId: string
  sessionToken: string
}

/**
 * Creates a LITE-mode, Sandbox session token for the preset avatar.
 * `is_sandbox: true` uses the free Sandbox avatar (no credits).
 */
export async function createSessionToken(
  apiKey: string,
  avatarId: string,
  fetcher: Fetcher = fetch
): Promise<CreatedToken> {
  const data = await call({
    path: '/v1/sessions/token',
    headers: { 'X-API-KEY': apiKey },
    body: { mode: 'LITE', avatar_id: avatarId, is_sandbox: true },
    secrets: [apiKey],
    fetcher,
  })

  if (!nonEmptyString(data.session_id) || !nonEmptyString(data.session_token)) throw invalid('token')
  return { sessionId: data.session_id, sessionToken: data.session_token }
}

/**
 * Ends a session (safety net; the SDK normally stops its own session). A session LiveAvatar no longer knows about counts as already stopped. */
export async function stopSession(
  apiKey: string,
  sessionId: string,
  fetcher: Fetcher = fetch
): Promise<{ alreadyEnded: boolean }> {
  try {
    await send({
      path: '/v1/sessions/stop',
      headers: { 'X-API-KEY': apiKey },
      body: { session_id: sessionId, reason: 'USER_CLOSED' },
      secrets: [apiKey],
      fetcher,
    })
    return { alreadyEnded: false }
  } catch (error) {
    if (error instanceof HttpError && error.code === 'UPSTREAM_NOT_FOUND') return { alreadyEnded: true }
    throw error
  }
}
