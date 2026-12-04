import { HttpError, isUuid } from './http.js'

/** Base URL of the LiveAvatar REST API. */
export const LIVEAVATAR_API_URL = 'https://api.liveavatar.com'

type Env = Record<string, string | undefined>

const notConfigured = (message: string) => new HttpError(500, 'SERVER_NOT_CONFIGURED', message)

/**
 * Reads the LiveAvatar API key. It exists only on the server: it comes from the
 * server environment (Vercel Environment Variables, or the local `.env` during
 * development), is never prefixed `VITE_`, and is never returned or logged.
 *
 * Error messages name the variables but never include their values.
 */
export function readApiKey(env: Env = process.env): string {
  const apiKey = env.AVATAR_API_KEY?.trim()
  if (!apiKey) {
    throw notConfigured('LiveAvatar is not configured on the server. Missing environment variable: AVATAR_API_KEY.')
  }
  return apiKey
}

/** Reads the preset avatar ID (only the server decides which avatar is used). */
export function readAvatarId(env: Env = process.env): string {
  const avatarId = env.AVATAR_ID?.trim()
  if (!avatarId) {
    throw notConfigured('LiveAvatar is not configured on the server. Missing environment variable: AVATAR_ID.')
  }
  if (!isUuid(avatarId)) {
    throw notConfigured('The AVATAR_ID environment variable is not a valid avatar ID (UUID).')
  }
  return avatarId
}
