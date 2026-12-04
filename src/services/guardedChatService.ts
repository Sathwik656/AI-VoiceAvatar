import type { ConversationTurn, DatasetQueryResult } from '../types/datasetQuery'
import type { DatasetMetadata } from '../types/companyData'
import type { GuardrailResult } from '../types/businessGuardrail'
import type { TranscriptEntry } from '../types/conversationMemory'
import {
  NEED_CLARIFICATION_MESSAGE,
  classifyBusinessQuestion,
  getGuardrailMessage,
  isConversationRecall,
  isConversational,
  isQuestionApproved,
  type ClassifyOptions,
} from './businessGuardrailService'
import { getCompanyDatasetMetadata } from './companyDataService'
import { RECALL_FAILURE_MESSAGE, generateRecallResponse } from './conversationRecallService'
import { getConversationalResponse } from './conversationalService'
import {
  appendConversationTurn,
  describeConversationHistory,
  processBusinessQuery,
  toConversationTurn,
  type ProcessQueryOptions,
} from './datasetQueryService'
import type { Chat } from './geminiService'
import { generateGroundedResponse } from './groundedResponseService'

/**
 * The guarded ARIA conversation workflow:
 *
 *   message + recent approved context
 *     -> classifyBusinessQuestion   CONVERSATIONAL       -> fixed ARIA reply (no data, no model answer)
 *                                   CONVERSATION_RECALL  -> answered from the current chat transcript only
 *                                   OUT_OF_SCOPE         -> fixed rejection
 *                                   NEED_CLARIFICATION   -> focused clarification question
 *                                   IN_SCOPE             -> continue
 *     -> processBusinessQuery       anything but SUCCESS -> safe message
 *     -> generateGroundedResponse   only for SUCCESS
 *
 * There is no path from a rejected, unverified or failed message to Gemini
 * answer generation, and no fallback to unrestricted answering. Every failure
 * resolves to a safe, user-facing message; internal details never reach it.
 *
 * Conversation context is structured: a bounded list of validated queries and
 * their calculated results. It is never raw chat text, and a rejected or
 * conversational message never changes it.
 *
 * NOTE: this runs in the browser. It is a product-quality guardrail, not a
 * security boundary; anyone who can modify the frontend can bypass it.
 */

export type GuardedOutcome =
  | 'ANSWERED'
  | 'CONVERSATIONAL'
  | 'CONVERSATION_RECALL'
  | 'OUT_OF_SCOPE'
  | 'NEED_CLARIFICATION'
  | 'NO_DATA'
  | 'UNSUPPORTED_METRIC'
  | 'INVALID_QUERY'
  /** A technical failure (API, network, dataset, ...). Shown safely, never spoken. */
  | 'UNAVAILABLE'

export interface GuardedChatResponse {
  outcome: GuardedOutcome
  /** The text to show (and, unless `isError`, speak). Never contains internals. */
  text: string
  /** True for technical failures, which follow the existing "⚠️, not spoken" convention. */
  isError: boolean
  /**
   * The context for the next message. Equals the input history unless this
   * message was answered successfully, in which case that query is appended.
   */
  nextHistory: ConversationTurn[]
}

/** Replaceable collaborators (the real services by default). Used by tests. */
export interface GuardedChatDependencies {
  classify: (question: string, options?: ClassifyOptions) => Promise<GuardrailResult>
  query: (question: string, options?: ProcessQueryOptions) => Promise<DatasetQueryResult>
  generateAnswer: (chat: Chat, question: string, result: DatasetQueryResult) => Promise<string>
  getMetadata: () => Promise<DatasetMetadata>
  /** Answers a question about the current conversation from the transcript only. */
  recall: (question: string, transcript: readonly TranscriptEntry[]) => Promise<string>
}

const defaultDependencies: GuardedChatDependencies = {
  classify: classifyBusinessQuestion,
  query: processBusinessQuery,
  generateAnswer: generateGroundedResponse,
  getMetadata: getCompanyDatasetMetadata,
  recall: generateRecallResponse,
}

/* -------------------------------------------------------------------------- */
/* User-facing messages                                                       */
/* -------------------------------------------------------------------------- */

export const GENERIC_FAILURE_MESSAGE =
  "I couldn't process that request right now. Please try again in a moment."

export const ANSWER_FAILURE_MESSAGE =
  "I calculated the results but couldn't put the answer together right now. Please try asking again."

export const INVALID_QUERY_MESSAGE =
  "I couldn't turn that into a question the Caelix dataset can answer. Try naming the metric (revenue, passengers, base fare or taxes) and, if you like, an airline, route, cabin class or period."

const MAX_OPTIONS_IN_MESSAGE = 12

function reply(
  outcome: GuardedOutcome,
  text: string,
  nextHistory: ConversationTurn[],
  isError = false
): GuardedChatResponse {
  return { outcome, text, isError, nextHistory }
}

function noDataMessage(result: DatasetQueryResult): string {
  const filters = result.filterDescriptions.length > 0 ? ` for ${result.filterDescriptions.join('; ')}` : ''
  const { start, end } = result.coverage
  const coverage = start && end ? ` The dataset covers ${start} to ${end}.` : ''
  return `That information isn't available in the Caelix Airline Sales Dataset. There are no matching records${filters}.${coverage}`
}

function unsupportedMetricMessage(result: DatasetQueryResult): string {
  const issue = result.issues.find((i) => i.code === 'UNSUPPORTED_METRIC')
  const named = issue ? `${issue.message} ` : "That metric isn't available in the dataset. "
  const options = (issue?.validOptions ?? []).map((label) => label.replace(/\s*\(USD\)/, '').toLowerCase())
  const supported = options.length > 0 ? ` I can help with: ${options.join(', ')}.` : ''
  return `${named}I can't answer it or estimate it from other data.${supported}`
}

function invalidQueryMessage(result: DatasetQueryResult): string {
  const technical = result.issues.some((i) =>
    ['PLAN_REQUEST_FAILED', 'PLAN_TIMEOUT', 'DATASET_UNAVAILABLE'].includes(i.code)
  )
  if (technical) return GENERIC_FAILURE_MESSAGE

  // A value that is not in the dataset: say which, and what is available.
  const unknown = result.issues.find((i) => i.code === 'UNKNOWN_FILTER_VALUE' && i.validOptions?.length)
  if (unknown) {
    const options = unknown.validOptions!.slice(0, MAX_OPTIONS_IN_MESSAGE).join(', ')
    return `${unknown.message} The available ${unknown.field ?? 'values'} are: ${options}.`
  }
  return INVALID_QUERY_MESSAGE
}

/* -------------------------------------------------------------------------- */
/* Workflow                                                                   */
/* -------------------------------------------------------------------------- */

export interface GuardedChatInput {
  question: string
  /** The existing chat session; only ever used for grounded answers. */
  chat: Chat
  /** Recent successfully answered queries (oldest first), for follow-ups. */
  history: ConversationTurn[]
  /**
   * Everything shown in the chat before this message, in order. Used only to
   * answer questions about the conversation itself; never for business answers.
   */
  transcript?: readonly TranscriptEntry[]
}

/**
 * Runs the full guarded workflow for one message. Always resolves, never
 * throws, and calls answer generation only for a SUCCESS query result.
 */
export async function runGuardedConversation(
  input: GuardedChatInput,
  overrides: Partial<GuardedChatDependencies> = {}
): Promise<GuardedChatResponse> {
  const deps = { ...defaultDependencies, ...overrides }
  const { question, chat, history, transcript = [] } = input

  try {
    // Step 1: retrieve the relevant conversation context (structured, validated data only).
    const approvedContext =
      history.length > 0 ? describeConversationHistory(history, await deps.getMetadata()) : undefined

    // Step 2: classify the intent. Every message is judged independently; the
    // context can only help resolve a follow-up, never make a message acceptable.
    const classification = await deps.classify(question, { approvedContext })

    // Step 3: route.
    if (isConversational(classification)) {
      // Fixed ARIA reply: no dataset access, no model answer, context unchanged.
      return reply('CONVERSATIONAL', getConversationalResponse(classification.conversationType), history)
    }

    if (isConversationRecall(classification)) {
      // Recall: answered only from the current-session transcript. No dataset
      // access, and the structured business context is left unchanged.
      try {
        return reply('CONVERSATION_RECALL', await deps.recall(question, transcript), history)
      } catch {
        return reply('UNAVAILABLE', RECALL_FAILURE_MESSAGE, history, true)
      }
    }

    if (!isQuestionApproved(classification)) {
      const message = getGuardrailMessage(classification) ?? NEED_CLARIFICATION_MESSAGE
      if (classification.failedClosed && classification.errorCode !== 'QUESTION_TOO_LONG') {
        return reply('UNAVAILABLE', message, history, true)
      }
      return reply(
        classification.classification === 'OUT_OF_SCOPE' ? 'OUT_OF_SCOPE' : 'NEED_CLARIFICATION',
        message,
        history
      )
    }

    // IN_SCOPE: resolve with context -> plan -> validate -> calculate.
    const result = await deps.query(question, { history })

    switch (result.status) {
      case 'NO_DATA':
        return reply('NO_DATA', noDataMessage(result), history)
      case 'UNSUPPORTED_METRIC':
        return reply('UNSUPPORTED_METRIC', unsupportedMetricMessage(result), history)
      case 'NEED_CLARIFICATION':
        return reply('NEED_CLARIFICATION', result.clarificationQuestion ?? NEED_CLARIFICATION_MESSAGE, history)
      case 'INVALID_QUERY': {
        const message = invalidQueryMessage(result)
        return message === GENERIC_FAILURE_MESSAGE
          ? reply('UNAVAILABLE', message, history, true)
          : reply('INVALID_QUERY', message, history)
      }
      case 'SUCCESS':
        break
      default:
        // Unknown status: fail closed rather than answer.
        return reply('UNAVAILABLE', GENERIC_FAILURE_MESSAGE, history, true)
    }

    // Grounded answer, only reached with a SUCCESS result.
    try {
      const answer = await deps.generateAnswer(chat, question, result)
      return reply('ANSWERED', answer, appendConversationTurn(history, toConversationTurn(result)))
    } catch {
      return reply('UNAVAILABLE', ANSWER_FAILURE_MESSAGE, history, true)
    }
  } catch {
    // Anything unexpected: safe message, no internals, no unrestricted fallback.
    return reply('UNAVAILABLE', GENERIC_FAILURE_MESSAGE, history, true)
  }
}
