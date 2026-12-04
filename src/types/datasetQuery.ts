/**
 * Types for dataset-based query processing.
 *
 * A "query plan" is the structured, untrusted output of the model. It is
 * validated against these types and the real dataset before anything runs.
 */

import type { SalesTotals } from './companyData'

/** Metrics the dataset can answer. Anything else is rejected, never approximated. */
export const SUPPORTED_METRICS = [
  'TOTAL_REVENUE',
  'TOTAL_PASSENGERS',
  'TOTAL_BASE_FARE',
  'TOTAL_TAXES',
  'AVERAGE_REVENUE_PER_PASSENGER',
  'RECORD_COUNT',
] as const
export type MetricName = (typeof SUPPORTED_METRICS)[number]

/** Sentinels the model may use instead of a metric. */
export const METRIC_UNSUPPORTED = 'UNSUPPORTED'
export const METRIC_UNCLEAR = 'UNCLEAR'

export const SUPPORTED_DIMENSIONS = [
  'AIRLINE',
  'ROUTE',
  'ORIGIN',
  'DESTINATION',
  'CABIN',
  'YEAR',
  'MONTH',
] as const
export type QueryDimension = (typeof SUPPORTED_DIMENSIONS)[number]

export const FILTER_FIELDS = [
  'airline',
  'route',
  'origin',
  'destination',
  'cabin',
  'year',
  'month',
] as const
export type FilterField = (typeof FILTER_FIELDS)[number]

export type QueryStatus =
  | 'SUCCESS'
  | 'NO_DATA'
  | 'UNSUPPORTED_METRIC'
  | 'INVALID_QUERY'
  | 'NEED_CLARIFICATION'

export type SortDirection = 'ASC' | 'DESC'

/** Validated filters with values canonicalised to the dataset's own spelling. */
export interface QueryFilters {
  airline?: string[]
  /** Route codes such as `DXB-LHR`. */
  route?: string[]
  origin?: string[]
  destination?: string[]
  cabin?: string[]
  year?: number[]
  /** Month numbers 1-12. */
  month?: number[]
}

/** Inclusive period bounds as `YYYY-MM`; either side may be open. */
export interface QueryDateRange {
  start: string | null
  end: string | null
}

/** A fully validated query, safe to execute. */
export interface QueryPlan {
  metric: MetricName
  groupBy: QueryDimension[]
  filters: QueryFilters
  dateRange: QueryDateRange | null
  sort: SortDirection | null
  limit: number | null
}

/**
 * The last successfully answered query, kept so a short follow-up ("What about
 * 2024?") can build on it. It is derived only from a validated, executed plan,
 * never from raw chat text or model output.
 */
export interface PreviousQueryContext {
  metric: MetricName
  groupBy: QueryDimension[]
  filters: QueryFilters
  dateRange: QueryDateRange | null
  sort: SortDirection | null
  limit: number | null
}

/**
 * One answered business query, kept for follow-ups. Built only from a validated
 * plan and its calculated results, never from raw chat text or model output.
 */
export interface ConversationTurn {
  query: PreviousQueryContext
  metricLabel: string
  unit: MetricUnit | null
  /** The leading result rows (labels from the dataset, values calculated in JS). */
  rows: Array<{ label: string; value: number | null }>
  totalGroups: number
}

/** Comparison of exactly two groups, calculated in JS from the validated rows. */
export interface QueryComparison {
  /**
   * CHRONOLOGICAL: `from` is the earlier year/month and `to` the later one.
   * RANKED: `from` is the lower value and `to` the higher one.
   */
  basis: 'CHRONOLOGICAL' | 'RANKED'
  from: { label: string; value: number }
  to: { label: string; value: number }
  /** `to.value - from.value`, rounded to 2 decimals. Negative for a decrease. */
  difference: number
  /** `difference / from.value * 100`, rounded to 2 decimals; null if `from` is 0. */
  percentChange: number | null
  direction: 'INCREASE' | 'DECREASE' | 'NO_CHANGE'
}

export interface QueryIssue {
  code: string
  field?: string
  message: string
  /** Allowed values, when the problem is an unknown value. */
  validOptions?: string[]
}

export interface QueryResultRow {
  /** 1-based position after sorting and limiting. */
  rank: number
  label: string
  /** The requested metric for this row; null if undefined (e.g. 0 passengers). */
  value: number | null
  recordCount: number
  /** Dimension values for this row, e.g. `{ AIRLINE: "Emirates" }`. */
  dimensions: Record<string, string>
}

export type MetricUnit = 'USD' | 'passengers' | 'records'

export interface DatasetQueryResult {
  status: QueryStatus
  metric: MetricName | null
  metricLabel: string | null
  unit: MetricUnit | null
  groupBy: QueryDimension[]
  filters: QueryFilters
  /** Human-readable description of every applied filter. */
  filterDescriptions: string[]
  dateRange: QueryDateRange | null
  sort: SortDirection | null
  limit: number | null
  /** Records matching the filters, before grouping. */
  recordCount: number
  /** Number of groups before `limit` was applied. */
  totalGroups: number
  results: QueryResultRow[]
  /** Overall totals for the matching records (null when nothing matched). */
  totals: SalesTotals | null
  /** Present when a single-dimension query produced exactly two groups. */
  comparison: QueryComparison | null
  /** A focused question for the user, when the planner asked for clarification. */
  clarificationQuestion?: string
  /** Plain-language summary of the outcome for the answer step. */
  message: string
  issues: QueryIssue[]
  /** Non-fatal adjustments, e.g. a filter value corrected to dataset spelling. */
  notes: string[]
  source: string
  coverage: { start: string | null; end: string | null; totalRecords: number }
}

/** Sends a query-planning request and returns the model's raw text output. */
export type QueryPlanGenerator = (request: {
  systemInstruction: string
  userContent: string
}) => Promise<string>
