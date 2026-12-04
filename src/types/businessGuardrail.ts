/**
 * Types for the business-domain classification guardrail.
 */

/**
 * The only outcomes a message can be classified as.
 *
 * CONVERSATIONAL covers greetings, ARIA's identity/role/capabilities, thanks and
 * other basic conversation. It never leads to dataset access or free-form
 * model answers: the reply is chosen from fixed text by `ConversationType`.
 *
 * CONVERSATION_RECALL covers questions about the current chat itself (summaries,
 * earlier questions and answers). It is answered only from the in-memory
 * transcript, never from the dataset or general knowledge.
 */
export const CLASSIFICATIONS = [
  'IN_SCOPE',
  'OUT_OF_SCOPE',
  'NEED_CLARIFICATION',
  'CONVERSATIONAL',
  'CONVERSATION_RECALL',
] as const

export type Classification = (typeof CLASSIFICATIONS)[number]

/** What kind of conversational message it was; selects the fixed reply. */
export const CONVERSATION_TYPES = [
  'GREETING',
  'IDENTITY',
  'ROLE',
  'CAPABILITIES',
  'HELP',
  'HOW_TO_USE',
  'THANKS',
  'FAREWELL',
  'SMALL_TALK',
  'GENERAL',
] as const

export type ConversationType = (typeof CONVERSATION_TYPES)[number]

/** Why a result was produced without a valid model classification. */
export type GuardrailErrorCode =
  | 'QUESTION_TOO_LONG'
  | 'DATASET_UNAVAILABLE'
  | 'CLASSIFICATION_REQUEST_FAILED'
  | 'CLASSIFICATION_TIMEOUT'
  | 'EMPTY_RESPONSE'
  | 'INVALID_JSON'
  | 'INVALID_RESPONSE_SHAPE'
  | 'UNEXPECTED_CLASSIFICATION'

export interface GuardrailResult {
  classification: Classification
  /**
   * Short internal explanation, intended for logs and debugging.
   * Not meant to be shown to the user (use `getGuardrailMessage` instead).
   */
  reason: string
  /**
   * True when the question could not be verified (API error, malformed output,
   * unavailable dataset, ...). The question must be treated as NOT approved.
   */
  failedClosed: boolean
  errorCode?: GuardrailErrorCode
  /** Set only when `classification` is CONVERSATIONAL. */
  conversationType?: ConversationType
  /**
   * A focused question to ask the user, for NEED_CLARIFICATION. Sanitised and
   * length-capped; absent when the model gave none or it was not usable.
   */
  clarificationQuestion?: string
}

/** Input to the model call; kept separate so the transport can be replaced in tests. */
export interface ClassificationRequest {
  /** Trusted instructions plus dataset scope. Never contains user text. */
  systemInstruction: string
  /** The untrusted user question, JSON-encoded. */
  userContent: string
}

/** Sends a classification request and returns the model's raw text output. */
export type ClassificationGenerator = (request: ClassificationRequest) => Promise<string>
