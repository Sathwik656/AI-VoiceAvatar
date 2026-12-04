/**
 * Splits a reply into sentence-based segments for text-to-speech.
 *
 * Why: one Gemini TTS call returns the whole audio inside one JSON response, and
 * Vercel limits a response to 4.5 MB. A short reply is still ONE segment (one
 * request); a long reply becomes several, spoken one after another.
 *
 * Guarantees:
 *  - segments are contiguous pieces of the original text, in order, with their
 *    punctuation (nothing is rewritten, reordered or silently dropped);
 *  - a segment is at most `maxSegmentChars` long, and never ends in the middle of
 *    a word (the only exception is a single unbroken "word" longer than the limit,
 *    such as a very long URL, which has to be cut);
 *  - sentences are packed together up to the limit, and a segment shorter than
 *    `minSegmentChars` is merged into a neighbour when the limit allows it;
 *  - if the reply exceeds `maxSegments` or `maxTotalChars`, the first segments that
 *    fit are kept and the rest is REPORTED (`omittedSegments`, `omittedChars`),
 *    never dropped quietly.
 */

export interface SegmentLimits {
  /** Longest segment, in characters. */
  maxSegmentChars: number
  /**
   * Optional smaller ceiling for the first segment of a multi-segment reply so
   * Gemini TTS generates the opening audio faster while later segments prefetch.
   */
  firstSegmentMaxChars?: number
  /** Short replies up to this length always stay in a single TTS request. */
  fastSingleSegmentChars?: number
  /** Shortest segment worth a request of its own (merged into a neighbour when possible). */
  minSegmentChars: number
  /** Most segments spoken for one reply. */
  maxSegments: number
  /** Most characters spoken for one reply. */
  maxTotalChars: number
}

export const DEFAULT_SEGMENT_LIMITS: SegmentLimits = {
  maxSegmentChars: 500,
  firstSegmentMaxChars: 180,
  fastSingleSegmentChars: 220,
  minSegmentChars: 80,
  maxSegments: 8,
  maxTotalChars: 3_500,
}

export interface SegmentedText {
  segments: string[]
  /** Segments left unspoken because of `maxSegments` / `maxTotalChars`. */
  omittedSegments: number
  omittedChars: number
  /** Length of the (trimmed) input. */
  totalChars: number
}

/** Words that end in a period without ending the sentence. */
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'inc', 'ltd', 'co', 'corp', 'no', 'fig', 'approx',
  'e.g', 'i.e', 'u.s', 'u.k', 'a.m', 'p.m', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
])

interface Range {
  start: number
  end: number
}

interface ResolvedLimits {
  maxSegmentChars: number
  firstSegmentMaxChars: number
  fastSingleSegmentChars: number
  minSegmentChars: number
  maxSegments: number
  maxTotalChars: number
}

function resolveLimits(limits: Partial<SegmentLimits>): ResolvedLimits {
  const merged = { ...DEFAULT_SEGMENT_LIMITS, ...limits }
  const whole = (value: number | undefined, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
  const maxSegmentChars = whole(merged.maxSegmentChars, DEFAULT_SEGMENT_LIMITS.maxSegmentChars)
  const hasCustomMaxWithoutFirst =
    limits.maxSegmentChars !== undefined &&
    Number.isFinite(limits.maxSegmentChars) &&
    limits.maxSegmentChars >= 1 &&
    limits.firstSegmentMaxChars === undefined
  const rawFirstMax = hasCustomMaxWithoutFirst
    ? maxSegmentChars
    : whole(merged.firstSegmentMaxChars, maxSegmentChars)
  const firstSegmentMaxChars = Math.min(maxSegmentChars, Math.max(1, rawFirstMax))
  const fastSingleSegmentChars = hasCustomMaxWithoutFirst
    ? maxSegmentChars
    : Math.min(maxSegmentChars, whole(merged.fastSingleSegmentChars, maxSegmentChars))

  return {
    maxSegmentChars,
    firstSegmentMaxChars,
    fastSingleSegmentChars,
    minSegmentChars: Math.min(whole(merged.minSegmentChars, 1), Math.floor(maxSegmentChars / 2)),
    maxSegments: whole(merged.maxSegments, DEFAULT_SEGMENT_LIMITS.maxSegments),
    // Always room for at least one full segment.
    maxTotalChars: Math.max(whole(merged.maxTotalChars, DEFAULT_SEGMENT_LIMITS.maxTotalChars), maxSegmentChars),
  }
}

/** Whether the period that ends at `end` (exclusive) really ends a sentence. */
function periodEndsSentence(text: string, sentenceStart: number, terminatorEnd: number, end: number): boolean {
  const before = text.slice(sentenceStart, terminatorEnd - 1) // the sentence so far, without the period
  const word = before.match(/[A-Za-z0-9.]+$/)?.[0]?.toLowerCase() ?? ''
  if (ABBREVIATIONS.has(word.replace(/\.$/, ''))) return false
  // An initial such as "J. Smith".
  if (/^[a-z]$/.test(word) && /(^|\s)[A-Z]$/.test(before)) return false
  // A list marker such as "1. Revenue" (the number is the whole sentence so far).
  if (/^\s*\d+$/.test(before)) return false

  // After the period: a lowercase word continues the sentence ("etc. and ...").
  const next = text.slice(end).match(/\S/)?.[0]
  return !(next && /[a-z]/.test(next))
}

/** Sentence ranges over the original text, in order. */
function splitSentences(text: string): Range[] {
  const ranges: Range[] = []
  let start = 0
  const boundary = /[.!?…]+["'”’)\]]*(?=\s)|\n+/g
  let match: RegExpExecArray | null
  while ((match = boundary.exec(text))) {
    const end = match.index + match[0].length
    if (match[0].startsWith('\n')) {
      if (match.index > start) ranges.push({ start, end: match.index })
      start = end
      continue
    }
    const terminators = match[0].replace(/["'”’)\]]+$/, '')
    const terminatorEnd = match.index + terminators.length
    if (terminators.slice(-1) === '.' && !terminators.includes('…') && !periodEndsSentence(text, start, terminatorEnd, end)) continue
    ranges.push({ start, end })
    start = end
  }
  if (start < text.length) ranges.push({ start, end: text.length })

  // Trim whitespace inside each range and drop empty ones.
  return ranges
    .map(({ start: s, end: e }) => {
      let a = s
      let b = e
      while (a < b && /\s/.test(text[a])) a++
      while (b > a && /\s/.test(text[b - 1])) b--
      return { start: a, end: b }
    })
    .filter((range) => range.end > range.start)
}

/** Cuts a range that is longer than `max` at clause or word boundaries. */
function splitLong(text: string, range: Range, max: number, min: number): Range[] {
  const pieces: Range[] = []
  let start = range.start
  while (range.end - start > max) {
    const window = text.slice(start, start + max + 1)
    let cut = -1

    // 1. The last clause boundary (after ; : , or a closing bracket) that leaves a sensible piece.
    const clause = /[;:,)]\s/g
    let found: RegExpExecArray | null
    while ((found = clause.exec(window))) {
      if (found.index + 1 >= min && found.index + 1 <= max) cut = found.index + 1
    }
    // 2. Otherwise the last space.
    if (cut < 0) {
      const space = window.slice(0, max + 1).search(/\s\S*$/)
      if (space > 0) cut = space
    }
    // 3. An unbroken run longer than the limit: cut it (unavoidable).
    if (cut < 1) cut = max

    pieces.push({ start, end: start + cut })
    start += cut
    while (start < range.end && /\s/.test(text[start])) start++
  }
  if (start < range.end) pieces.push({ start, end: range.end })
  return pieces.map((piece) => {
    let b = piece.end
    while (b > piece.start && /\s/.test(text[b - 1])) b--
    return { start: piece.start, end: b }
  })
}

/** Splits `text` into speakable segments. See the file comment for the guarantees. */
export function segmentText(input: string, limitOverrides: Partial<SegmentLimits> = {}): SegmentedText {
  const limits = resolveLimits(limitOverrides)
  const text = input.replace(/\r\n?/g, '\n').trim()
  if (!text) return { segments: [], omittedSegments: 0, omittedChars: 0, totalChars: 0 }

  const { maxSegmentChars: max, firstSegmentMaxChars: firstMax, fastSingleSegmentChars: fastSingle, minSegmentChars: min } = limits

  // Fast path: short replies fit safely in a single TTS request with zero segmentation overhead.
  if (text.length <= fastSingle) {
    return {
      segments: [text],
      omittedSegments: 0,
      omittedChars: 0,
      totalChars: text.length,
    }
  }

  // Sentences, with any that is too long cut into smaller pieces.
  const sentences = splitSentences(text)
  const pieces = sentences.flatMap((range) => (range.end - range.start > max ? splitLong(text, range, max, min) : [range]))

  // A single sentence that fits within maxSegmentChars stays whole in one request.
  if (pieces.length <= 1 && text.length <= max) {
    return {
      segments: [text],
      omittedSegments: 0,
      omittedChars: 0,
      totalChars: text.length,
    }
  }

  // Pack pieces greedily. Segment 0 uses `firstMax` so the opening speech returns quickly;
  // subsequent segments pack up to `max` while Segment 0 plays.
  const packed: Range[] = []
  let current: Range | null = null
  for (const piece of pieces) {
    const activeLimit = packed.length === 0 ? firstMax : max
    if (current && piece.end - current.start <= activeLimit) {
      current = { start: current.start, end: piece.end }
    } else {
      if (current) packed.push(current)
      current = piece
    }
  }
  if (current) packed.push(current)

  // Merge segments that are too short into a neighbour, when the limit allows it.
  const length = (range: Range) => range.end - range.start
  let merged = true
  while (merged && packed.length > 1) {
    merged = false
    for (let index = 0; index < packed.length; index++) {
      if (length(packed[index]) >= min) continue
      const previous = packed[index - 1]
      const next = packed[index + 1]
      const prevLimit = index - 1 === 0 ? firstMax : max
      const currLimit = index === 0 ? firstMax : max
      if (previous && packed[index].end - previous.start <= prevLimit) {
        packed.splice(index - 1, 2, { start: previous.start, end: packed[index].end })
        merged = true
        break
      }
      if (next && next.end - packed[index].start <= currLimit) {
        packed.splice(index, 2, { start: packed[index].start, end: next.end })
        merged = true
        break
      }
    }
  }

  const all = packed.map((range) => text.slice(range.start, range.end))

  // Apply the count and total-length limits, and say what was left out.
  const segments: string[] = []
  let used = 0
  for (const segment of all) {
    if (segments.length >= limits.maxSegments || used + segment.length > limits.maxTotalChars) break
    segments.push(segment)
    used += segment.length
  }
  const omitted = all.slice(segments.length)
  return {
    segments,
    omittedSegments: omitted.length,
    omittedChars: omitted.reduce((sum, segment) => sum + segment.length, 0),
    totalChars: text.length,
  }
}
