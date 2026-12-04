/**
 * Types shared by ARIA's voice pipeline (segmenting, queue, playback, controller).
 *
 * Response and segment IDs are owned by the application. They are NOT LiveAvatar
 * event IDs: the SDK's `repeatAudio()` returns an ID that does not match the IDs
 * on the wire, and its speaking events carry no per-utterance correlation.
 */

export type ResponseId = string
export type SegmentId = string

/** The state of ARIA's voice for the response in progress. */
export type SpeechStage = 'idle' | 'generating_audio' | 'speaking' | 'interrupted' | 'completed' | 'error'

/** The stage the user sees: `generating_response` is added while the LLM is still writing the answer. */
export type VoiceStage = SpeechStage | 'generating_response'

/** Where a segment is (or was) played. */
export type PlaybackTarget = 'avatar' | 'browser'

/**
 * How sure we are that a segment was really played.
 *  - confirmed:   the avatar reported start and end (or the browser fired `ended`).
 *  - estimated:   the avatar reported a start but never an end; a timer ended the segment.
 *  - unconfirmed: the avatar reported nothing; the audio was submitted and a timer ended the segment.
 */
export type SegmentCompletion = 'confirmed' | 'estimated' | 'unconfirmed'

export type SegmentStatus = 'pending' | 'generating' | 'ready' | 'playing' | 'completed' | 'failed' | 'cancelled'

export interface QueuedSegment {
  id: SegmentId
  responseId: ResponseId
  index: number
  text: string
  status: SegmentStatus
  target: PlaybackTarget | null
  completion: SegmentCompletion | null
  /** User-safe failure message when `status` is `failed`. */
  error: string | null
}

export interface PlaybackOutcome {
  target: PlaybackTarget
  completion: SegmentCompletion
}
