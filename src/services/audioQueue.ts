import type { PlaybackTarget, QueuedSegment, ResponseId, SegmentCompletion, SegmentId, SegmentStatus } from '../types/speech'

/**
 * The segments of ONE spoken response, in order, with their state.
 *
 * This is bookkeeping only (no timers, no I/O): the response controller decides
 * when to synthesize and play, and records the result here. Keeping it separate
 * makes the rules testable on their own:
 *
 *  - IDs belong to the application (`resp-3`, `resp-3-seg-0`), never to LiveAvatar;
 *  - at most one segment is `playing`, and a segment is only started when the
 *    previous one has finished (`startPlaying` refuses otherwise);
 *  - a segment that failed or was cancelled never changes the others;
 *  - `cancel()` clears everything that has not finished, once, and afterwards the
 *    queue accepts no more changes (stale work cannot revive it).
 */

const isFinished = (status: SegmentStatus): boolean => status === 'completed' || status === 'failed' || status === 'cancelled'

export interface QueueSummary {
  total: number
  completed: number
  failed: number
  cancelled: number
}

export class SpeechQueue {
  readonly responseId: ResponseId
  private readonly items: QueuedSegment[]
  private cancelled = false

  constructor(responseId: ResponseId, texts: readonly string[]) {
    this.responseId = responseId
    this.items = texts.map((text, index) => ({
      id: segmentIdFor(responseId, index),
      responseId,
      index,
      text,
      status: 'pending' as SegmentStatus,
      target: null,
      completion: null,
      error: null,
    }))
  }

  /** A copy of the segments, so callers cannot change the queue's state by accident. */
  get segments(): readonly QueuedSegment[] {
    return this.items.map((item) => ({ ...item }))
  }

  get length(): number {
    return this.items.length
  }

  get isCancelled(): boolean {
    return this.cancelled
  }

  /** The segment being played, if any. */
  get current(): QueuedSegment | null {
    const playing = this.items.find((item) => item.status === 'playing')
    return playing ? { ...playing } : null
  }

  /** Segments that have not started playing and have not finished. */
  get pending(): readonly QueuedSegment[] {
    return this.items.filter((item) => !isFinished(item.status) && item.status !== 'playing').map((item) => ({ ...item }))
  }

  /** True when every segment has finished (completed, failed or cancelled). */
  get isDone(): boolean {
    return this.items.every((item) => isFinished(item.status))
  }

  get(segmentId: SegmentId): QueuedSegment | null {
    const item = this.items.find((candidate) => candidate.id === segmentId)
    return item ? { ...item } : null
  }

  /** Marks a segment as being synthesized or ready. Ignored once finished or cancelled. */
  setStage(segmentId: SegmentId, status: 'generating' | 'ready'): void {
    const item = this.find(segmentId)
    if (!item || this.cancelled || isFinished(item.status) || item.status === 'playing') return
    item.status = status
  }

  /**
   * Starts playing a segment. Returns false (and changes nothing) when the queue is
   * cancelled, the segment is finished, or another segment is still playing: this is
   * what stops two segments from ever overlapping.
   */
  startPlaying(segmentId: SegmentId, target: PlaybackTarget): boolean {
    const item = this.find(segmentId)
    if (!item || this.cancelled || isFinished(item.status)) return false
    if (this.items.some((other) => other.status === 'playing' && other !== item)) return false
    item.status = 'playing'
    item.target = target
    return true
  }

  /** Records that the segment was played. */
  complete(segmentId: SegmentId, completion: SegmentCompletion): void {
    const item = this.find(segmentId)
    if (!item || this.cancelled || isFinished(item.status)) return
    item.status = 'completed'
    item.completion = completion
  }

  /** Records that this segment could not be spoken. The other segments are unaffected. */
  fail(segmentId: SegmentId, message: string): void {
    const item = this.find(segmentId)
    if (!item || this.cancelled || isFinished(item.status)) return
    item.status = 'failed'
    item.error = message
  }

  /** Puts a segment that was interrupted mid-playback back in the queue (used to continue it in the browser). */
  requeue(segmentId: SegmentId): void {
    const item = this.find(segmentId)
    if (!item || this.cancelled || item.status !== 'playing') return
    item.status = 'ready'
    item.target = null
  }

  /** The first segment that has not started and has not finished, if any. */
  next(): QueuedSegment | null {
    const item = this.items.find((candidate) => !isFinished(candidate.status) && candidate.status !== 'playing')
    return item ? { ...item } : null
  }

  /**
   * Cancels everything that has not finished (including the segment playing) and
   * freezes the queue. Returns how many segments were cancelled. Safe to repeat.
   */
  cancel(): number {
    this.cancelled = true
    let count = 0
    for (const item of this.items) {
      if (isFinished(item.status)) continue
      item.status = 'cancelled'
      count += 1
    }
    return count
  }

  summary(): QueueSummary {
    const count = (status: SegmentStatus) => this.items.filter((item) => item.status === status).length
    return { total: this.items.length, completed: count('completed'), failed: count('failed'), cancelled: count('cancelled') }
  }

  private find(segmentId: SegmentId): QueuedSegment | undefined {
    return this.items.find((candidate) => candidate.id === segmentId)
  }
}

export const segmentIdFor = (responseId: ResponseId, index: number): SegmentId => `${responseId}-seg-${index}`
