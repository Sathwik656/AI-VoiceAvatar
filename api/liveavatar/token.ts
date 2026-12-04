import { handleCreateToken } from '../../server/liveavatar/handlers.js'

// POST /api/liveavatar/token - creates a LITE + Sandbox session token (server-side API key).
export default { fetch: handleCreateToken }
