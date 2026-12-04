import type { IncomingMessage, ServerResponse } from 'node:http'
import { loadEnv, type Plugin } from 'vite'

/**
 * Development only. `vite` does not run Vercel Serverless Functions, so this
 * plugin serves the same handlers (api/liveavatar/token.ts, stop.ts and api/gemini-tts.ts)
 * from the Vite dev server. In production Vercel runs those files directly; this plugin is not
 * part of the build.
 *
 * The secret variables are read from the existing `.env` / `.env.local` files
 * into the dev server's `process.env` only. They are not prefixed `VITE_`, so
 * Vite never bundles them into browser code.
 */

// Only these names are copied into the dev server's process.env, for the API handlers.
// VITE_GEMINI_API_KEY is the project's existing Gemini key: the speech handler reuses it
// as a fallback when GEMINI_API_KEY is not set.
const SERVER_ONLY_VARIABLES = [
  'AVATAR_ID',
  'AVATAR_API_KEY',
  'GEMINI_API_KEY',
  'VITE_GEMINI_API_KEY',
  'GEMINI_TTS_MODEL',
  'GEMINI_TTS_VOICE',
] as const

const ROUTES: Record<string, string> = {
  '/api/liveavatar/token': '/api/liveavatar/token.ts',
  '/api/liveavatar/stop': '/api/liveavatar/stop.ts',
  '/api/gemini-tts': '/api/gemini-tts.ts',
}

const MAX_BODY_BYTES = 64 * 1024

async function toRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(name, item))
    else if (value !== undefined) headers.set(name, value)
  }

  const method = req.method ?? 'GET'
  let body: Buffer | undefined
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > MAX_BODY_BYTES) break
      chunks.push(buffer)
    }
    body = Buffer.concat(chunks)
  }

  return new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
    method,
    headers,
    body: body && body.length > 0 ? new Uint8Array(body) : undefined,
  })
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status
  response.headers.forEach((value, name) => res.setHeader(name, value))
  res.end(Buffer.from(await response.arrayBuffer()))
}

export function liveAvatarDevApi(): Plugin {
  return {
    name: 'aria-liveavatar-dev-api',
    apply: 'serve',
    configureServer(server) {
      const env = loadEnv(server.config.mode, server.config.envDir || server.config.root, '')
      for (const name of SERVER_ONLY_VARIABLES) {
        if (process.env[name] === undefined && env[name] !== undefined) process.env[name] = env[name]
      }

      server.middlewares.use(async (req, res, next) => {
        const entry = ROUTES[(req.url ?? '').split('?')[0]]
        if (!entry) return next()

        try {
          const module = await server.ssrLoadModule(entry)
          const handler = module.default as { fetch: (request: Request) => Promise<Response> }
          await sendResponse(res, await handler.fetch(await toRequest(req)))
        } catch {
          res.statusCode = 500
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong while handling the avatar request.' } }))
        }
      })
    },
  }
}
