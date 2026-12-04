import { handleStop } from '../../server/liveavatar/handlers.js'

// POST /api/liveavatar/stop - ends a session.
export default { fetch: handleStop }
