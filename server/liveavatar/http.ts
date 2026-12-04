/**
 * Small HTTP helpers shared by the LiveAvatar serverless endpoints.
 * Handlers use Web-standard Request/Response objects (supported by Vercel's
 * Node.js runtime), which also lets the local dev server call them directly.
 */

/** An error that is safe to show to the browser (never contains secrets). */
export class HttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  // Responses can contain per-session credentials: never cache them.
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...headers } })
}

export function errorResponse(error: HttpError, headers: Record<string, string> = {}): Response {
  return jsonResponse(error.status, { error: { code: error.code, message: error.message } }, headers)
}

const MAX_BODY_BYTES = 8 * 1024

/**
 * Checks the request before any work is done:
 *  - only the expected method is accepted;
 *  - a browser request from another origin is refused (these endpoints spend
 *    LiveAvatar credits, and no CORS headers are ever sent);
 *  - the body must be JSON, which a plain cross-site form post cannot send.
 */
export function guardRequest(request: Request, method: 'POST'): void {
  if (request.method !== method) {
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', `Use ${method} for this endpoint.`)
  }

  const origin = request.headers.get('origin')
  if (origin) {
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? new URL(request.url).host
    let originHost: string | null = null
    try {
      originHost = new URL(origin).host
    } catch {
      originHost = null
    }
    if (!host || originHost !== host) {
      throw new HttpError(403, 'FORBIDDEN_ORIGIN', 'This request is not allowed from this origin.')
    }
  }

  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the request body as application/json.')
  }
}

/** Reads a small JSON object body. An empty body is treated as `{}`. */
export async function readJsonObject(request: Request, maxBytes: number = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.')
  }

  let text: string
  try {
    text = await request.text()
  } catch {
    throw new HttpError(400, 'INVALID_BODY', 'The request body could not be read.')
  }
  if (text.length > maxBytes) {
    throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.')
  }
  if (text.trim() === '') return {}

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'The request body is not valid JSON.')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'INVALID_BODY', 'The request body must be a JSON object.')
  }
  return parsed as Record<string, unknown>
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value)
