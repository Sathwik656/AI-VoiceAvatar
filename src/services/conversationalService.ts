import type { ConversationType } from '../types/businessGuardrail'

/**
 * Conversational replies for ARIA.
 *
 * Greetings, identity, role and capability questions are answered from fixed,
 * reviewed text. That keeps ARIA's identity consistent and means a
 * conversational message can never become an open-ended model answer or reach
 * the company data.
 */

export const CONVERSATIONAL_RESPONSES: Record<ConversationType, string> = {
  GREETING: "Hello! I'm ARIA, your AI business assistant. How can I help you today?",
  IDENTITY:
    "I'm ARIA, an AI business assistant designed to help with Caelix business information and insights.",
  ROLE:
    'My role is to assist with business-related queries, provide airline sales insights, analyze revenue and passenger data, and help you understand business performance.',
  CAPABILITIES:
    'I can help you analyze airline revenue, passenger volumes, route performance, cabin-class comparisons, and business trends using available company information.',
  HELP:
    'Of course. I can help with airline revenue, passenger volumes, route and cabin-class performance, and business trends. What would you like to know?',
  HOW_TO_USE:
    'You can type or speak your question, for example "What is the total revenue for Emirates?". You can then follow up with questions like "What about Qatar Airways?" or "Compare both."',
  THANKS: "You're welcome! Let me know if there is anything else you would like to review.",
  FAREWELL: 'Goodbye! Come back any time you need business insights.',
  SMALL_TALK:
    "I'm doing well, thank you. How can I help you with Caelix's business information today?",
  GENERAL: 'Understood. Let me know which business information you would like to explore.',
}

/** The fixed reply for a conversational message (never empty). */
export function getConversationalResponse(type: ConversationType | undefined): string {
  return CONVERSATIONAL_RESPONSES[type ?? 'GENERAL'] ?? CONVERSATIONAL_RESPONSES.GENERAL
}

/**
 * Lower-cases, removes punctuation and apostrophes, collapses spaces, so that
 * "What's your name?" and "whats your name" compare equal.
 */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const SHORTCUTS: ReadonlyArray<[ConversationType, readonly string[]]> = [
  [
    'GREETING',
    [
      'hi', 'hii', 'hello', 'hey', 'hi there', 'hello there', 'hey there', 'greetings',
      'good morning', 'good afternoon', 'good evening',
      'hi aria', 'hello aria', 'hey aria', 'good morning aria', 'good afternoon aria', 'good evening aria',
    ],
  ],
  [
    'IDENTITY',
    [
      'who are you', 'who is this', 'what are you', 'whats your name', 'what is your name',
      'your name', 'tell me your name', 'are you an ai assistant', 'are you an ai', 'are you a bot',
      'are you a robot', 'are you aria', 'introduce yourself', 'tell me about yourself',
    ],
  ],
  [
    'ROLE',
    [
      'what is your role', 'what is your role here', 'whats your role', 'whats your role here',
      'what do you do', 'what is your job', 'what is your purpose', 'what are you here for',
    ],
  ],
  [
    'CAPABILITIES',
    [
      'what can you help me with', 'what can you help with', 'what can you do', 'what are your capabilities',
      'what are your abilities', 'what are your features', 'how can you help me', 'how can you help',
      'what kind of questions can i ask', 'what questions can i ask', 'what can i ask you', 'what can i ask',
    ],
  ],
  ['HELP', ['can you help me', 'can you help', 'i need help', 'help', 'help me', 'could you help me']],
  [
    'HOW_TO_USE',
    ['how do i use you', 'how do i use this', 'how does this work', 'how do i talk to you', 'how do i ask you'],
  ],
  [
    'THANKS',
    [
      'thanks', 'thank you', 'thank you very much', 'thanks a lot', 'many thanks', 'thanks aria',
      'thank you aria', 'cheers', 'much appreciated', 'appreciate it',
    ],
  ],
  ['FAREWELL', ['bye', 'goodbye', 'good bye', 'see you', 'see you later', 'bye bye', 'good night']],
  ['SMALL_TALK', ['how are you', 'how are you doing', 'how do you do', 'hows it going', 'how are you today']],
  [
    'GENERAL',
    ['ok', 'okay', 'great', 'good', 'nice', 'cool', 'got it', 'understood', 'i see', 'alright', 'perfect', 'awesome', 'sounds good'],
  ],
]

const SHORTCUT_LOOKUP: ReadonlyMap<string, ConversationType> = new Map(
  SHORTCUTS.flatMap(([type, phrases]) => phrases.map((phrase) => [phrase, type] as const))
)

/**
 * Recognises a message that is, in its entirety, one of a fixed list of plain
 * conversational phrases. Anything with extra words ("Hi, tell me a joke") does
 * not match and goes to the model classifier instead.
 */
export function matchConversationalShortcut(text: string): ConversationType | null {
  if (typeof text !== 'string' || text.length > 80) return null
  return SHORTCUT_LOOKUP.get(normalize(text)) ?? null
}
