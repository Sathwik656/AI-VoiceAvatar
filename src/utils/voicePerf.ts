/**
 * Development-only performance measurements for ARIA's response-to-speech pipeline.
 * Uses `performance.now()` and logs only timing deltas in dev mode (never message
 * text, keys or tokens, and never surfaced to normal users).
 */

export type VoicePerfStage =
  | 'requestStarted'
  | 'llmResponseReceived'
  | 'messageDisplayed'
  | 'ttsRequestStarted'
  | 'ttsResponseReceived'
  | 'audioProcessingCompleted'
  | 'audioTransmissionStarted'
  | 'firstSpeechStarted'
  | 'webSpeechSpeakCalled'
  | 'webSpeechOnStart'

export interface VoicePerfTrace {
  id: string
  marks: Partial<Record<VoicePerfStage, number>>
  loggedSummary: boolean
}

const isDevMode = (): boolean => {
  try {
    return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV)
  } catch {
    return false
  }
}

const nowMs = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()

const traces = new Map<string, VoicePerfTrace>()
const MAX_TRACES = 20

function roundMs(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : null
}

function delta(marks: Partial<Record<VoicePerfStage, number>>, from: VoicePerfStage, to: VoicePerfStage): number | null {
  const start = marks[from]
  const end = marks[to]
  if (typeof start !== 'number' || typeof end !== 'number') return null
  return roundMs(Math.max(0, end - start))
}

export function startVoicePerfTrace(id: string): void {
  if (!isDevMode() || !id) return
  if (traces.size >= MAX_TRACES) {
    const oldest = traces.keys().next().value
    if (oldest) traces.delete(oldest)
  }
  traces.set(id, {
    id,
    marks: { requestStarted: nowMs() },
    loggedSummary: false,
  })
}

export function markVoicePerf(id: string | null | undefined, stage: VoicePerfStage, timestamp?: number): void {
  if (!isDevMode() || !id) return
  let trace = traces.get(id)
  if (!trace) {
    if (traces.size >= MAX_TRACES) {
      const oldest = traces.keys().next().value
      if (oldest) traces.delete(oldest)
    }
    trace = { id, marks: {}, loggedSummary: false }
    traces.set(id, trace)
  }
  // Keep the earliest mark for first-audio stages in multi-segment responses.
  if (trace.marks[stage] !== undefined && stage !== 'requestStarted') {
    return
  }
  trace.marks[stage] = timestamp ?? nowMs()

  if (stage === 'firstSpeechStarted' && !trace.loggedSummary) {
    trace.loggedSummary = true
    const summary = getVoicePerfSummary(id)
    if (summary) {
      console.debug(`[voice-perf] ${id}`, summary)
    }
  }
}

export interface VoicePerfSummary {
  llmMs: number | null
  displayToTtsStartMs: number | null
  ttsWaitMs: number | null
  audioProcessMs: number | null
  processToTxMs: number | null
  txToFirstSpeechMs: number | null
  displayToFirstSpeechMs: number | null
  totalRequestToSpeechMs: number | null
  webSpeechStartDelayMs: number | null
}

export function getVoicePerfSummary(id: string): VoicePerfSummary | null {
  const trace = traces.get(id)
  if (!trace) return null
  const m = trace.marks
  return {
    llmMs: delta(m, 'requestStarted', 'llmResponseReceived'),
    displayToTtsStartMs: delta(m, 'messageDisplayed', 'ttsRequestStarted'),
    ttsWaitMs: delta(m, 'ttsRequestStarted', 'ttsResponseReceived'),
    audioProcessMs: delta(m, 'ttsResponseReceived', 'audioProcessingCompleted'),
    processToTxMs: delta(m, 'audioProcessingCompleted', 'audioTransmissionStarted'),
    txToFirstSpeechMs: delta(m, 'audioTransmissionStarted', 'firstSpeechStarted'),
    displayToFirstSpeechMs: delta(m, 'messageDisplayed', 'firstSpeechStarted'),
    totalRequestToSpeechMs: delta(m, 'requestStarted', 'firstSpeechStarted'),
    webSpeechStartDelayMs: delta(m, 'webSpeechSpeakCalled', 'webSpeechOnStart'),
  }
}

export function clearVoicePerfTraces(): void {
  traces.clear()
}

