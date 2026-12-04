import { GoogleGenAI, type Chat } from '@google/genai'

// Re-export Chat type for consumers
export type { Chat }

// Model configuration - easily changeable
export const GEMINI_MODEL = 'gemini-3.5-flash-lite'

const SESSION_MAX_OUTPUT_TOKENS = 2048

// System instruction for ARIA's behavior
const SYSTEM_INSTRUCTION = `You are ARIA, an AI Business Assistant integrated into Caelix Analytics.

Your behavior:
- Professional, friendly, and conversational
- Capable of answering general questions
- Capable of explaining business, analytics, and technical concepts
- Concise and easy to understand
- Able to maintain context during the current conversation

Important: You do NOT have access to Caelix Analytics business data, dashboards, or internal systems unless that data is explicitly provided to you in the conversation. Do not pretend to have access to real-time data or internal systems.

Keep responses as clean text suitable for text-to-speech synthesis.`

/**
 * Creates a new GoogleGenAI client using the API key from Vite environment variables.
 * NOTE: This is a development-only approach. In production, API keys should never
 * be exposed in frontend code - use a backend proxy instead.
 */
function createClient(): GoogleGenAI {
  const apiKey = import.meta.env.VITE_GEMINI_API_KEY

  if (!apiKey) {
    throw new Error(
      'Gemini API key not found. Please add VITE_GEMINI_API_KEY to your .env file.'
    )
  }

  return new GoogleGenAI({ apiKey })
}

/**
 * Creates a new chat session with the configured model and system instruction.
 * Returns the chat instance for sending messages.
 */
export function createChatSession(): Chat {
  const client = createClient()

  return client.chats.create({
    model: GEMINI_MODEL,
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      // Limit history for context window management
      maxOutputTokens: SESSION_MAX_OUTPUT_TOKENS,
    },
  })
}

/**
 * Converts the application's ChatMessage format to Google GenAI's Message format.
 */
export function convertToGeminiMessages(
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
): any[] {
  return messages.map((msg) => ({
    role: msg.role === 'user' ? 'user' : 'model',
    parts: [{ text: msg.content }],
  }))
}

export interface SendMessageOptions {
  /**
   * Replaces the session's system instruction for this message only. The SDK
   * replaces (not merges) the session config when a per-message config is
   * given, so the other session settings are repeated here.
   */
  systemInstruction?: string
}

export interface StatelessRequest {
  systemInstruction: string
  contents: string
  maxOutputTokens?: number
  temperature?: number
}

/**
 * One stateless Gemini call (no chat session, so nothing is added to the
 * session history). Used for answers that must not become part of the grounded
 * business conversation, such as conversation recall.
 */
export async function generateStatelessText(request: StatelessRequest): Promise<string> {
  const response = await createClient().models.generateContent({
    model: GEMINI_MODEL,
    contents: request.contents,
    config: {
      systemInstruction: request.systemInstruction,
      maxOutputTokens: request.maxOutputTokens ?? SESSION_MAX_OUTPUT_TOKENS,
      temperature: request.temperature ?? 0.2,
    },
  })
  return response.text ?? ''
}

/**
 * Sends a message to Gemini and returns the response text.
 * Maintains conversation history through the chat session.
 */
export async function sendMessageToGemini(
  chat: Chat,
  userMessage: string,
  options: SendMessageOptions = {}
): Promise<string> {
  try {
    const response = await chat.sendMessage({
      message: userMessage,
      ...(options.systemInstruction
        ? {
            config: {
              systemInstruction: options.systemInstruction,
              maxOutputTokens: SESSION_MAX_OUTPUT_TOKENS,
              temperature: 0.2,
            },
          }
        : {}),
    })
    return response.text ?? 'I apologize, but I didn\'t receive a proper response.'
  } catch (error) {
    console.error('Gemini API error:', error)

    if (error instanceof Error) {
      // Re-throw the original error message if available for clearer debugging
      throw error
    }

    throw new Error('Failed to get response from ARIA. Please try again.')
  }
}