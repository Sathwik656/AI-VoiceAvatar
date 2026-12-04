import { handleSpeech } from '../server/geminiTts/handlers.js'

// POST /api/gemini-tts - turns reply text into speech with Gemini (server-side API key).
export default { fetch: handleSpeech }
