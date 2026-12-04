/**
 * Types for the Caelix airline sales dataset.
 * Runtime constants here describe the dataset *schema* only; every value,
 * metadata entry and aggregate is derived from the parsed CSV.
 */

/** The 14 columns every valid dataset must contain. */
export const REQUIRED_COLUMNS = [
  'Period_Start',
  'Year',
  'Month',
  'Month_Number',
  'Airline',
  'Leg',
  'Origin',
  'Destination',
  'Leg_Name',
  'Cabin',
  'Passengers',
  'Base_Fare_USD',
  'Taxes_USD',
  'Total_Revenue_USD',
] as const

export type RequiredColumn = (typeof REQUIRED_COLUMNS)[number]

/** Number of data records the Caelix dataset is expected to contain. */
export const EXPECTED_RECORD_COUNT = 2304

/** Original, unmodified (trimmed) cell text for each column of a row. */
export type RawSalesRow = Readonly<Record<RequiredColumn, string>>

/** One monthly sales record for an airline / leg / cabin combination. */
export interface SalesRecord {
  /** 1-based row position in the source CSV (including intro rows). */
  sourceRow: number
  /** Period start as a UTC date (midnight). */
  periodStart: Date
  /** Period start as `YYYY-MM-DD`. */
  periodStartIso: string
  year: number
  month: string
  monthNumber: number
  airline: string
  /** Route code such as `DXB-LHR`. */
  leg: string
  origin: string
  destination: string
  /** Human-readable route name such as `Dubai–London`. */
  legName: string
  cabin: string
  passengers: number
  baseFareUsd: number
  taxesUsd: number
  totalRevenueUsd: number
  /** Original cell text as it appeared in the CSV. */
  raw: RawSalesRow
}

export type ValidationSeverity = 'error' | 'warning'

export interface ValidationIssue {
  /** 1-based source row, or null for dataset-level issues. */
  sourceRow: number | null
  column: RequiredColumn | null
  severity: ValidationSeverity
  code: string
  message: string
}

/** A data row that failed validation. Reported, never silently dropped. */
export interface InvalidRecord {
  sourceRow: number
  cells: string[]
  errors: ValidationIssue[]
}

export interface ColumnValidation {
  required: readonly RequiredColumn[]
  /** Header cells found in the CSV. */
  found: string[]
  missing: RequiredColumn[]
  unexpected: string[]
}

export interface DatasetValidation {
  /** True when columns, record count and every record are valid. */
  isValid: boolean
  /** 1-based row number of the detected header row. */
  headerRowNumber: number
  introRowsSkipped: number
  /** Text of the rows that appeared before the header (title, notes, blanks). */
  introRows: string[]
  emptyRowsSkipped: number
  columns: ColumnValidation
  totalDataRows: number
  validRecordCount: number
  invalidRecordCount: number
  expectedRecordCount: number
  recordCountMatchesExpected: boolean
  warningCount: number
  /** Stored issues (capped); see `issueCountsByCode` for full counts. */
  issues: ValidationIssue[]
  issuesTruncated: boolean
  issueCountsByCode: Record<string, number>
  /** Errors reported by the CSV parser itself. */
  parseErrors: string[]
  summary: string
}

export interface RouteInfo {
  leg: string
  legName: string
  origin: string
  destination: string
}

export interface MonthInfo {
  monthNumber: number
  month: string
}

export type NumericMetricField =
  | 'passengers'
  | 'baseFareUsd'
  | 'taxesUsd'
  | 'totalRevenueUsd'

export interface NumericMetricInfo {
  field: NumericMetricField
  /** Original CSV column name. */
  column: RequiredColumn
  min: number
  max: number
  total: number
  average: number
}

export interface DatasetMetadata {
  totalRecords: number
  airlines: string[]
  routes: RouteInfo[]
  origins: string[]
  destinations: string[]
  cabins: string[]
  years: number[]
  months: MonthInfo[]
  dateRange: { min: string | null; max: string | null }
  numericMetrics: NumericMetricInfo[]
}

export interface CompanyDataset {
  records: SalesRecord[]
  invalidRecords: InvalidRecord[]
  validation: DatasetValidation
  metadata: DatasetMetadata
}

/** A single value or a list of values; an empty list means "no filter". */
export type TextFilterValue = string | readonly string[]
export type NumberFilterValue = number | readonly number[]
/** Month as a number (1-12) or a name/abbreviation such as `March` / `Mar`. */
export type MonthFilterValue = number | string | readonly (number | string)[]

/** All filters are optional; omitted filters match every record. */
export interface SalesFilters {
  airline?: TextFilterValue
  /** Matches the route code (`DXB-LHR`) or route name (`Dubai–London`). */
  route?: TextFilterValue
  origin?: TextFilterValue
  destination?: TextFilterValue
  cabin?: TextFilterValue
  year?: NumberFilterValue
  month?: MonthFilterValue
  /** Inclusive start period as `YYYY-MM`. Open-ended when omitted. */
  periodFrom?: string
  /** Inclusive end period as `YYYY-MM`. Open-ended when omitted. */
  periodTo?: string
}

export interface SalesTotals {
  recordCount: number
  totalPassengers: number
  totalBaseFareUsd: number
  totalTaxesUsd: number
  totalRevenueUsd: number
  /** Total revenue divided by total passengers; null when there are no passengers. */
  averageRevenuePerPassengerUsd: number | null
}

export interface GroupSummary extends SalesTotals {
  key: string
  label: string
}

export type GroupDimension =
  | 'airline'
  | 'route'
  | 'origin'
  | 'destination'
  | 'cabin'
  | 'year'
  | 'month'
  | 'yearMonth'

export type GroupSortBy = 'revenue' | 'passengers' | 'key'

/** A group formed by one or more dimensions (e.g. airline + year). */
export interface MultiGroupSummary extends GroupSummary {
  parts: Array<{ dimension: GroupDimension; key: string; label: string }>
}

export interface CabinComparison {
  economy: SalesTotals
  business: SalesTotals
  /** Business revenue minus Economy revenue. */
  revenueDifferenceUsd: number
  /** Share of (Economy + Business) revenue, in percent; null if both are zero. */
  economyRevenueSharePercent: number | null
  businessRevenueSharePercent: number | null
  /** Cabins present in the data that are neither Economy nor Business. */
  otherCabins: string[]
}
