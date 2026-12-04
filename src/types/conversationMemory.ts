/**
 * Types for in-memory conversation recall.
 *
 * The transcript is exactly what was shown in the chat during the current
 * session, in its original order. It is used only to answer questions about the
 * conversation itself ("What did we discuss?"); it is never used to answer or to
 * approve a business question.
 */

export type TranscriptRole = 'user' | 'assistant'

export interface TranscriptEntry {
  role: TranscriptRole
  text: string
}

/** The model request for a recall answer; kept separate so tests can replace the transport. */
export interface RecallRequest {
  /** Trusted instructions. Never contains conversation text. */
  systemInstruction: string
  /** The untrusted conversation and question, JSON-encoded. */
  userContent: string
}

export type RecallGenerator = (request: RecallRequest) => Promise<string>
