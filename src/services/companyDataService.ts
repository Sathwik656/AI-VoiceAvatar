import Papa from 'papaparse'
import {
  EXPECTED_RECORD_COUNT,
  REQUIRED_COLUMNS,
  type CabinComparison,
  type CompanyDataset,
  type DatasetMetadata,
  type DatasetValidation,
  type GroupDimension,
  type GroupSortBy,
  type GroupSummary,
  type InvalidRecord,
  type MonthFilterValue,
  type MonthInfo,
  type MultiGroupSummary,
  type NumericMetricField,
  type NumericMetricInfo,
  type RawSalesRow,
  type RequiredColumn,
  type RouteInfo,
  type SalesFilters,
  type SalesRecord,
  type SalesTotals,
  type ValidationIssue,
} from '../types/companyData'

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

/** Thrown when the dataset cannot be loaded or has no usable structure. */
export class CompanyDataError extends Error {
  details: string[]

  constructor(message: string, options?: { details?: string[]; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'CompanyDataError'
    this.details = options?.details ?? []
  }
}

/* -------------------------------------------------------------------------- */
/* Schema constants (structure only - no dataset values)                      */
/* -------------------------------------------------------------------------- */

const MAX_HEADER_SEARCH_ROWS = 100
const MAX_STORED_ISSUES = 200

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const

/** Numeric columns that metadata and aggregation report on. */
const NUMERIC_METRICS: ReadonlyArray<{ field: NumericMetricField; column: RequiredColumn }> = [
  { field: 'passengers', column: 'Passengers' },
  { field: 'baseFareUsd', column: 'Base_Fare_USD' },
  { field: 'taxesUsd', column: 'Taxes_USD' },
  { field: 'totalRevenueUsd', column: 'Total_Revenue_USD' },
]

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

const toCents = (dollars: number): number => Math.round(dollars * 100)
const centsToDollars = (cents: number): number => cents / 100

function normalizeText(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
}

function toList<T>(value: T | readonly T[] | undefined): T[] {
  if (value === undefined) return []
  return Array.isArray(value) ? [...(value as readonly T[])] : [value as T]
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b))
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Parses numbers such as `124`, `2,023`, `$69,091.41` or `-5`.
 * Returns null for anything else (blank, text, malformed grouping).
 */
function parseNumeric(raw: string): number | null {
  const match = /^(-)?\$?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?$/.exec(raw.trim())
  if (!match) return null
  const [, sign = '', integerPart = '', fraction = ''] = match
  const value = Number(`${sign}${integerPart.replace(/,/g, '')}${fraction}`)
  return Number.isFinite(value) ? value : null
}

/** Parses `01-Jan-2023` (or ISO `2023-01-01`) into a UTC date. */
function parsePeriodStart(raw: string): Date | null {
  const text = raw.trim()
  let year: number
  let month: number
  let day: number

  const named = /^(\d{1,2})-([A-Za-z]{3,9})-(\d{4})$/.exec(text)
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)

  if (named) {
    day = Number(named[1])
    year = Number(named[3])
    const prefix = (named[2] ?? '').slice(0, 3).toLowerCase()
    month = MONTH_NAMES.findIndex((name) => name.slice(0, 3).toLowerCase() === prefix) + 1
    if (month === 0) return null
  } else if (iso) {
    year = Number(iso[1])
    month = Number(iso[2])
    day = Number(iso[3])
  } else {
    return null
  }

  const date = new Date(Date.UTC(year, month - 1, day))
  const isRealDate =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  return isRealDate ? date : null
}

function toIsoDate(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

/* -------------------------------------------------------------------------- */
/* CSV parsing and validation                                                 */
/* -------------------------------------------------------------------------- */

type HeaderIndex = Record<RequiredColumn, number>

interface HeaderLocation {
  rowIndex: number
  cells: string[]
  index: HeaderIndex
  missing: RequiredColumn[]
}

/**
 * Finds the real header row. The CSV starts with title/notes/blank rows, so the
 * first row is never assumed to be the header.
 */
function locateHeaderRow(rows: string[][]): HeaderLocation {
  const searchLimit = Math.min(rows.length, MAX_HEADER_SEARCH_ROWS)
  let best: { rowIndex: number; matched: number } | null = null

  for (let rowIndex = 0; rowIndex < searchLimit; rowIndex++) {
    const cells = (rows[rowIndex] ?? []).map((cell) => cell.trim().toLowerCase())
    const matched = REQUIRED_COLUMNS.filter((column) => cells.includes(column.toLowerCase())).length
    if (matched === REQUIRED_COLUMNS.length) {
      best = { rowIndex, matched }
      break
    }
    if (matched > 0 && (!best || matched > best.matched)) {
      best = { rowIndex, matched }
    }
  }

  if (!best) {
    throw new CompanyDataError(
      `No header row found in the first ${searchLimit} rows. Expected columns: ${REQUIRED_COLUMNS.join(', ')}.`
    )
  }

  const cells = (rows[best.rowIndex] ?? []).map((cell) => cell.trim())
  const lowered = cells.map((cell) => cell.toLowerCase())
  const index = {} as HeaderIndex
  const missing: RequiredColumn[] = []

  for (const column of REQUIRED_COLUMNS) {
    const position = lowered.indexOf(column.toLowerCase())
    if (position === -1) {
      missing.push(column)
      index[column] = -1
    } else {
      index[column] = position
    }
  }

  return { rowIndex: best.rowIndex, cells, index, missing }
}

interface RowResult {
  record: SalesRecord | null
  issues: ValidationIssue[]
}

function validateRow(
  cells: string[],
  header: HeaderLocation,
  sourceRow: number
): RowResult {
  const issues: ValidationIssue[] = []

  const raw = {} as Record<RequiredColumn, string>
  for (const column of REQUIRED_COLUMNS) {
    raw[column] = (cells[header.index[column]] ?? '').trim()
  }

  const addIssue = (
    severity: 'error' | 'warning',
    column: RequiredColumn | null,
    code: string,
    message: string
  ) => {
    issues.push({ sourceRow, column, severity, code, message })
  }

  if (cells.length !== header.cells.length) {
    addIssue(
      'error',
      null,
      'FIELD_COUNT',
      `Row has ${cells.length} fields but the header has ${header.cells.length}.`
    )
  }

  const text = (column: RequiredColumn): string | null => {
    if (raw[column] === '') {
      addIssue('error', column, 'MISSING_VALUE', `${column} is empty.`)
      return null
    }
    return raw[column]
  }

  const number = (
    column: RequiredColumn,
    options: { integer?: boolean; min?: number; max?: number } = {}
  ): number | null => {
    if (raw[column] === '') {
      addIssue('error', column, 'MISSING_VALUE', `${column} is empty.`)
      return null
    }
    const value = parseNumeric(raw[column])
    if (value === null) {
      addIssue('error', column, 'INVALID_NUMBER', `${column} "${raw[column]}" is not a valid number.`)
      return null
    }
    if (options.integer && !Number.isInteger(value)) {
      addIssue('error', column, 'NOT_INTEGER', `${column} "${raw[column]}" must be a whole number.`)
      return null
    }
    if (
      (options.min !== undefined && value < options.min) ||
      (options.max !== undefined && value > options.max)
    ) {
      addIssue('error', column, 'OUT_OF_RANGE', `${column} "${raw[column]}" is out of the allowed range.`)
      return null
    }
    return value
  }

  let periodStart: Date | null = null
  if (raw.Period_Start === '') {
    addIssue('error', 'Period_Start', 'MISSING_VALUE', 'Period_Start is empty.')
  } else {
    periodStart = parsePeriodStart(raw.Period_Start)
    if (!periodStart) {
      addIssue(
        'error',
        'Period_Start',
        'INVALID_DATE',
        `Period_Start "${raw.Period_Start}" is not a valid date (expected DD-Mon-YYYY).`
      )
    }
  }

  const year = number('Year', { integer: true, min: 1900, max: 2200 })
  const month = text('Month')
  const monthNumber = number('Month_Number', { integer: true, min: 1, max: 12 })
  const airline = text('Airline')
  const leg = text('Leg')
  const origin = text('Origin')
  const destination = text('Destination')
  const legName = text('Leg_Name')
  const cabin = text('Cabin')
  const passengers = number('Passengers', { integer: true, min: 0 })
  const baseFareUsd = number('Base_Fare_USD', { min: 0 })
  const taxesUsd = number('Taxes_USD', { min: 0 })
  const totalRevenueUsd = number('Total_Revenue_USD', { min: 0 })

  if (
    issues.some((issue) => issue.severity === 'error') ||
    periodStart === null ||
    year === null ||
    month === null ||
    monthNumber === null ||
    airline === null ||
    leg === null ||
    origin === null ||
    destination === null ||
    legName === null ||
    cabin === null ||
    passengers === null ||
    baseFareUsd === null ||
    taxesUsd === null ||
    totalRevenueUsd === null
  ) {
    return { record: null, issues }
  }

  // Consistency checks: reported as warnings, they do not invalidate the row.
  const expectedMonth = MONTH_NAMES[monthNumber - 1] ?? ''
  const monthText = normalizeText(month)
  if (
    monthText !== expectedMonth.toLowerCase() &&
    monthText !== expectedMonth.slice(0, 3).toLowerCase()
  ) {
    addIssue('warning', 'Month', 'MONTH_NAME_MISMATCH', `Month "${month}" does not match Month_Number ${monthNumber}.`)
  }
  if (periodStart.getUTCFullYear() !== year) {
    addIssue('warning', 'Year', 'DATE_YEAR_MISMATCH', `Year ${year} does not match Period_Start "${raw.Period_Start}".`)
  }
  if (periodStart.getUTCMonth() + 1 !== monthNumber) {
    addIssue('warning', 'Month_Number', 'DATE_MONTH_MISMATCH', `Month_Number ${monthNumber} does not match Period_Start "${raw.Period_Start}".`)
  }
  if (periodStart.getUTCDate() !== 1) {
    addIssue('warning', 'Period_Start', 'PERIOD_NOT_MONTH_START', `Period_Start "${raw.Period_Start}" is not the first day of a month.`)
  }
  if (normalizeText(leg) !== normalizeText(`${origin}-${destination}`)) {
    addIssue('warning', 'Leg', 'LEG_MISMATCH', `Leg "${leg}" does not match Origin/Destination "${origin}-${destination}".`)
  }
  if (Math.abs(toCents(baseFareUsd) + toCents(taxesUsd) - toCents(totalRevenueUsd)) > 1) {
    addIssue('warning', 'Total_Revenue_USD', 'TOTAL_MISMATCH', `Total_Revenue_USD ${totalRevenueUsd} differs from Base_Fare_USD + Taxes_USD.`)
  }

  return {
    record: {
      sourceRow,
      periodStart,
      periodStartIso: toIsoDate(periodStart),
      year,
      month,
      monthNumber,
      airline,
      leg,
      origin,
      destination,
      legName,
      cabin,
      passengers,
      baseFareUsd,
      taxesUsd,
      totalRevenueUsd,
      raw: raw as RawSalesRow,
    },
    issues,
  }
}

/**
 * Parses CSV text into a validated dataset. Pure and synchronous, so it can be
 * reused by the loader, tests, and any future data source.
 */
export function parseCompanyCsv(csvText: string): CompanyDataset {
  if (typeof csvText !== 'string' || csvText.trim() === '') {
    throw new CompanyDataError('The company dataset CSV is empty.')
  }

  // Normalise the BOM and line endings first. PapaParse auto-detects a single
  // newline style from the start of the file, so a file with mixed endings
  // (e.g. a row appended in an LF-only editor) would otherwise merge rows.
  const normalizedText = csvText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')

  const result = Papa.parse<string[]>(normalizedText, {
    header: false,
    delimiter: ',',
    newline: '\n',
    skipEmptyLines: false,
    dynamicTyping: false, // keep original text; numbers are converted explicitly
  })

  const parseErrors = result.errors.map(
    (error) =>
      `${error.row !== undefined ? `Row ${error.row + 1}: ` : ''}${error.message} (${error.code})`
  )

  const rows = result.data
  const header = locateHeaderRow(rows)

  if (header.missing.length > 0) {
    throw new CompanyDataError(
      `Dataset is missing required column(s): ${header.missing.join(', ')}.`,
      { details: [`Found columns: ${header.cells.join(', ')}`] }
    )
  }

  const introRows = rows
    .slice(0, header.rowIndex)
    .map((cells) => cells.filter((cell) => cell.trim() !== '').join(' | '))

  const records: SalesRecord[] = []
  const invalidRecords: InvalidRecord[] = []
  const issues: ValidationIssue[] = []
  const issueCountsByCode: Record<string, number> = {}
  let warningCount = 0
  let emptyRowsSkipped = 0
  let totalDataRows = 0

  const trackIssue = (issue: ValidationIssue) => {
    issueCountsByCode[issue.code] = (issueCountsByCode[issue.code] ?? 0) + 1
    if (issue.severity === 'warning') warningCount++
    if (issues.length < MAX_STORED_ISSUES) issues.push(issue)
  }

  for (let rowIndex = header.rowIndex + 1; rowIndex < rows.length; rowIndex++) {
    const cells = rows[rowIndex] ?? []
    if (cells.every((cell) => cell.trim() === '')) {
      emptyRowsSkipped++
      continue
    }

    totalDataRows++
    const sourceRow = rowIndex + 1
    const { record, issues: rowIssues } = validateRow(cells, header, sourceRow)
    rowIssues.forEach(trackIssue)

    if (record) {
      records.push(record)
    } else {
      invalidRecords.push({
        sourceRow,
        cells,
        errors: rowIssues.filter((issue) => issue.severity === 'error'),
      })
    }
  }

  const unexpected = header.cells.filter(
    (cell) =>
      cell !== '' && !REQUIRED_COLUMNS.some((column) => column.toLowerCase() === cell.toLowerCase())
  )
  const recordCountMatchesExpected = records.length === EXPECTED_RECORD_COUNT

  if (!recordCountMatchesExpected) {
    trackIssue({
      sourceRow: null,
      column: null,
      severity: 'error',
      code: 'RECORD_COUNT_MISMATCH',
      message: `Expected ${EXPECTED_RECORD_COUNT} valid records but found ${records.length}.`,
    })
  }

  const isValid =
    invalidRecords.length === 0 && recordCountMatchesExpected && parseErrors.length === 0

  const validation: DatasetValidation = {
    isValid,
    headerRowNumber: header.rowIndex + 1,
    introRowsSkipped: header.rowIndex,
    introRows,
    emptyRowsSkipped,
    columns: {
      required: REQUIRED_COLUMNS,
      found: header.cells,
      missing: header.missing,
      unexpected,
    },
    totalDataRows,
    validRecordCount: records.length,
    invalidRecordCount: invalidRecords.length,
    expectedRecordCount: EXPECTED_RECORD_COUNT,
    recordCountMatchesExpected,
    warningCount,
    issues,
    issuesTruncated: Object.values(issueCountsByCode).reduce((a, b) => a + b, 0) > issues.length,
    issueCountsByCode,
    parseErrors,
    summary:
      `Header found on row ${header.rowIndex + 1} (${header.rowIndex} intro rows skipped). ` +
      `${REQUIRED_COLUMNS.length - header.missing.length}/${REQUIRED_COLUMNS.length} required columns present. ` +
      `${totalDataRows} data rows: ${records.length} valid, ${invalidRecords.length} invalid ` +
      `(expected ${EXPECTED_RECORD_COUNT}). ${warningCount} warning(s).`,
  }

  return {
    records,
    invalidRecords,
    validation,
    metadata: buildDatasetMetadata(records),
  }
}

/* -------------------------------------------------------------------------- */
/* Metadata                                                                   */
/* -------------------------------------------------------------------------- */

/** Builds metadata dynamically from records; nothing is hardcoded. */
export function buildDatasetMetadata(records: readonly SalesRecord[]): DatasetMetadata {
  const routeMap = new Map<string, RouteInfo>()
  const monthMap = new Map<number, MonthInfo>()
  const years = new Set<number>()
  let minDate: string | null = null
  let maxDate: string | null = null

  for (const record of records) {
    if (!routeMap.has(record.leg)) {
      routeMap.set(record.leg, {
        leg: record.leg,
        legName: record.legName,
        origin: record.origin,
        destination: record.destination,
      })
    }
    if (!monthMap.has(record.monthNumber)) {
      monthMap.set(record.monthNumber, { monthNumber: record.monthNumber, month: record.month })
    }
    years.add(record.year)
    if (minDate === null || record.periodStartIso < minDate) minDate = record.periodStartIso
    if (maxDate === null || record.periodStartIso > maxDate) maxDate = record.periodStartIso
  }

  const numericMetrics: NumericMetricInfo[] = NUMERIC_METRICS.map(({ field, column }) => {
    let min = Infinity
    let max = -Infinity
    let totalCents = 0
    for (const record of records) {
      const value = record[field]
      if (value < min) min = value
      if (value > max) max = value
      totalCents += toCents(value)
    }
    const hasData = records.length > 0
    return {
      field,
      column,
      min: hasData ? min : 0,
      max: hasData ? max : 0,
      total: centsToDollars(totalCents),
      average: hasData ? Math.round(totalCents / records.length) / 100 : 0,
    }
  })

  return {
    totalRecords: records.length,
    airlines: sortedUnique(records.map((r) => r.airline)),
    routes: [...routeMap.values()].sort((a, b) => a.leg.localeCompare(b.leg)),
    origins: sortedUnique(records.map((r) => r.origin)),
    destinations: sortedUnique(records.map((r) => r.destination)),
    cabins: sortedUnique(records.map((r) => r.cabin)),
    years: [...years].sort((a, b) => a - b),
    months: [...monthMap.values()].sort((a, b) => a.monthNumber - b.monthNumber),
    dateRange: { min: minDate, max: maxDate },
    numericMetrics,
  }
}

/* -------------------------------------------------------------------------- */
/* Filtering                                                                  */
/* -------------------------------------------------------------------------- */

function resolveMonthNumber(value: number | string): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 12 ? value : null
  }
  const text = normalizeText(value)
  if (/^\d+$/.test(text)) return resolveMonthNumber(Number(text))
  const index = MONTH_NAMES.findIndex(
    (name) => name.toLowerCase() === text || name.slice(0, 3).toLowerCase() === text
  )
  return index === -1 ? null : index + 1
}

function textMatcher(value: SalesFilters['airline']): Set<string> | null {
  const items = toList(value).map(normalizeText).filter((item) => item !== '')
  return items.length > 0 ? new Set(items) : null
}

/**
 * Applies any combination of optional filters. Omitted (or empty) filters match
 * every record, so `filterRecords(records)` returns all records.
 */
export function filterRecords(
  records: readonly SalesRecord[],
  filters: SalesFilters = {}
): SalesRecord[] {
  const airlines = textMatcher(filters.airline)
  const routes = textMatcher(filters.route)
  const origins = textMatcher(filters.origin)
  const destinations = textMatcher(filters.destination)
  const cabins = textMatcher(filters.cabin)

  const yearList = toList(filters.year)
  const years = yearList.length > 0 ? new Set(yearList) : null

  const monthInputs = toList<number | string>(filters.month as MonthFilterValue | undefined)
  const months =
    monthInputs.length > 0
      ? new Set(monthInputs.map(resolveMonthNumber).filter((m): m is number => m !== null))
      : null

  const periodFrom = filters.periodFrom?.trim() || null
  const periodTo = filters.periodTo?.trim() || null

  return records.filter((record) => {
    if (periodFrom || periodTo) {
      const period = record.periodStartIso.slice(0, 7) // YYYY-MM
      if (periodFrom && period < periodFrom) return false
      if (periodTo && period > periodTo) return false
    }
    if (airlines && !airlines.has(normalizeText(record.airline))) return false
    if (
      routes &&
      !routes.has(normalizeText(record.leg)) &&
      !routes.has(normalizeText(record.legName))
    ) {
      return false
    }
    if (origins && !origins.has(normalizeText(record.origin))) return false
    if (destinations && !destinations.has(normalizeText(record.destination))) return false
    if (cabins && !cabins.has(normalizeText(record.cabin))) return false
    if (years && !years.has(record.year)) return false
    if (months && !months.has(record.monthNumber)) return false
    return true
  })
}

export const filterByAirline = (records: readonly SalesRecord[], airline: SalesFilters['airline']) =>
  filterRecords(records, { airline })
export const filterByRoute = (records: readonly SalesRecord[], route: SalesFilters['route']) =>
  filterRecords(records, { route })
export const filterByOrigin = (records: readonly SalesRecord[], origin: SalesFilters['origin']) =>
  filterRecords(records, { origin })
export const filterByDestination = (
  records: readonly SalesRecord[],
  destination: SalesFilters['destination']
) => filterRecords(records, { destination })
export const filterByCabin = (records: readonly SalesRecord[], cabin: SalesFilters['cabin']) =>
  filterRecords(records, { cabin })
export const filterByYear = (records: readonly SalesRecord[], year: SalesFilters['year']) =>
  filterRecords(records, { year })
export const filterByMonth = (records: readonly SalesRecord[], month: SalesFilters['month']) =>
  filterRecords(records, { month })

/* -------------------------------------------------------------------------- */
/* Aggregation (money is summed in integer cents to avoid float drift)        */
/* -------------------------------------------------------------------------- */

interface Accumulator {
  recordCount: number
  passengers: number
  baseCents: number
  taxCents: number
  revenueCents: number
}

const emptyAccumulator = (): Accumulator => ({
  recordCount: 0,
  passengers: 0,
  baseCents: 0,
  taxCents: 0,
  revenueCents: 0,
})

function accumulate(acc: Accumulator, record: SalesRecord): void {
  acc.recordCount += 1
  acc.passengers += record.passengers
  acc.baseCents += toCents(record.baseFareUsd)
  acc.taxCents += toCents(record.taxesUsd)
  acc.revenueCents += toCents(record.totalRevenueUsd)
}

function toTotals(acc: Accumulator): SalesTotals {
  return {
    recordCount: acc.recordCount,
    totalPassengers: acc.passengers,
    totalBaseFareUsd: centsToDollars(acc.baseCents),
    totalTaxesUsd: centsToDollars(acc.taxCents),
    totalRevenueUsd: centsToDollars(acc.revenueCents),
    averageRevenuePerPassengerUsd:
      acc.passengers > 0 ? Math.round(acc.revenueCents / acc.passengers) / 100 : null,
  }
}

export function calculateTotals(records: readonly SalesRecord[]): SalesTotals {
  const acc = emptyAccumulator()
  for (const record of records) accumulate(acc, record)
  return toTotals(acc)
}

export const getTotalPassengers = (records: readonly SalesRecord[]): number =>
  calculateTotals(records).totalPassengers
export const getTotalBaseFare = (records: readonly SalesRecord[]): number =>
  calculateTotals(records).totalBaseFareUsd
export const getTotalTaxes = (records: readonly SalesRecord[]): number =>
  calculateTotals(records).totalTaxesUsd
export const getTotalRevenue = (records: readonly SalesRecord[]): number =>
  calculateTotals(records).totalRevenueUsd
export const getAverageRevenuePerPassenger = (records: readonly SalesRecord[]): number | null =>
  calculateTotals(records).averageRevenuePerPassengerUsd

const DIMENSIONS: Record<GroupDimension, (r: SalesRecord) => { key: string; label: string }> = {
  airline: (r) => ({ key: r.airline, label: r.airline }),
  route: (r) => ({ key: r.leg, label: r.legName }),
  origin: (r) => ({ key: r.origin, label: r.origin }),
  destination: (r) => ({ key: r.destination, label: r.destination }),
  cabin: (r) => ({ key: r.cabin, label: r.cabin }),
  year: (r) => ({ key: String(r.year), label: String(r.year) }),
  month: (r) => ({ key: String(r.monthNumber), label: r.month }),
  yearMonth: (r) => ({
    key: `${r.year}-${pad2(r.monthNumber)}`,
    label: `${r.month} ${r.year}`,
  }),
}

const CHRONOLOGICAL: ReadonlySet<GroupDimension> = new Set(['year', 'month', 'yearMonth'])

/**
 * Groups records by one or more dimensions (e.g. airline + year) and totals each
 * group. Group keys join the parts with `|`, labels join them with ` / `.
 * Defaults to key order when any dimension is chronological, otherwise to
 * highest revenue first.
 */
export function groupSalesByDimensions(
  records: readonly SalesRecord[],
  dimensions: readonly GroupDimension[],
  sortBy: GroupSortBy = dimensions.some((d) => CHRONOLOGICAL.has(d)) ? 'key' : 'revenue'
): MultiGroupSummary[] {
  if (dimensions.length === 0) return []

  const describers = dimensions.map((dimension) => ({ dimension, describe: DIMENSIONS[dimension] }))
  const groups = new Map<string, { parts: MultiGroupSummary['parts']; acc: Accumulator }>()

  for (const record of records) {
    const parts = describers.map(({ dimension, describe }) => ({ dimension, ...describe(record) }))
    const key = parts.map((part) => part.key).join('|')
    let group = groups.get(key)
    if (!group) {
      group = { parts, acc: emptyAccumulator() }
      groups.set(key, group)
    }
    accumulate(group.acc, record)
  }

  const summaries: MultiGroupSummary[] = [...groups.entries()].map(([key, { parts, acc }]) => ({
    key,
    label: parts.map((part) => part.label).join(' / '),
    parts,
    ...toTotals(acc),
  }))

  const byKey = (a: GroupSummary, b: GroupSummary) =>
    a.key.localeCompare(b.key, undefined, { numeric: true })

  return summaries.sort((a, b) => {
    if (sortBy === 'revenue') return b.totalRevenueUsd - a.totalRevenueUsd || byKey(a, b)
    if (sortBy === 'passengers') return b.totalPassengers - a.totalPassengers || byKey(a, b)
    return byKey(a, b)
  })
}

/**
 * Groups records by a single dimension and totals each group. Chronological
 * dimensions default to key order; others default to highest revenue first.
 */
export function groupSalesBy(
  records: readonly SalesRecord[],
  dimension: GroupDimension,
  sortBy: GroupSortBy = CHRONOLOGICAL.has(dimension) ? 'key' : 'revenue'
): GroupSummary[] {
  return groupSalesByDimensions(records, [dimension], sortBy).map(
    ({ parts: _parts, ...summary }) => summary
  )
}

export const getRevenueByAirline = (records: readonly SalesRecord[]) =>
  groupSalesBy(records, 'airline', 'revenue')
export const getRevenueByRoute = (records: readonly SalesRecord[]) =>
  groupSalesBy(records, 'route', 'revenue')
export const getRevenueByCabin = (records: readonly SalesRecord[]) =>
  groupSalesBy(records, 'cabin', 'revenue')
export const getRevenueByYear = (records: readonly SalesRecord[]) =>
  groupSalesBy(records, 'year', 'key')
/** Revenue per calendar month (January-December), combined across years. */
export const getRevenueByMonth = (records: readonly SalesRecord[]) =>
  groupSalesBy(records, 'month', 'key')
/** Revenue per individual period (e.g. 2024-03). */
export const getRevenueByYearMonth = (records: readonly SalesRecord[]) =>
  groupSalesBy(records, 'yearMonth', 'key')
export const getPassengersByAirline = (records: readonly SalesRecord[]) =>
  groupSalesBy(records, 'airline', 'passengers')
export const getPassengersByRoute = (records: readonly SalesRecord[]) =>
  groupSalesBy(records, 'route', 'passengers')

export function compareEconomyVsBusiness(records: readonly SalesRecord[]): CabinComparison {
  const economyRecords = filterByCabin(records, 'Economy')
  const businessRecords = filterByCabin(records, 'Business')
  const economy = calculateTotals(economyRecords)
  const business = calculateTotals(businessRecords)

  const economyCents = toCents(economy.totalRevenueUsd)
  const businessCents = toCents(business.totalRevenueUsd)
  const combined = economyCents + businessCents
  const share = (cents: number): number | null =>
    combined > 0 ? Math.round((cents / combined) * 10000) / 100 : null

  return {
    economy,
    business,
    revenueDifferenceUsd: centsToDollars(businessCents - economyCents),
    economyRevenueSharePercent: share(economyCents),
    businessRevenueSharePercent: share(businessCents),
    otherCabins: sortedUnique(
      records
        .map((r) => r.cabin)
        .filter((cabin) => !['economy', 'business'].includes(normalizeText(cabin)))
    ),
  }
}

/* -------------------------------------------------------------------------- */
/* Loading and caching                                                        */
/* -------------------------------------------------------------------------- */

let datasetPromise: Promise<CompanyDataset> | null = null
let parseCount = 0

async function readBundledCsv(): Promise<string> {
  try {
    // Dynamic import keeps the ~290 KB CSV out of the main bundle until needed.
    const module = await import('../data/caelix-airline-sales.csv?raw')
    return module.default
  } catch (cause) {
    throw new CompanyDataError(
      'Failed to load the company dataset file (src/data/caelix-airline-sales.csv).',
      { cause }
    )
  }
}

/**
 * Loads, parses and validates the company dataset once. Concurrent and later
 * calls share the same cached result; a failed load is not cached so it can retry.
 */
export function loadCompanyDataset(): Promise<CompanyDataset> {
  if (!datasetPromise) {
    datasetPromise = readBundledCsv()
      .then((csvText) => {
        parseCount += 1
        return parseCompanyCsv(csvText)
      })
      .catch((error: unknown) => {
        datasetPromise = null
        throw error
      })
  }
  return datasetPromise
}

/** Number of times the CSV has actually been parsed (for cache verification). */
export const getCompanyDatasetParseCount = (): number => parseCount

/** Drops the cached dataset so the next load re-parses the CSV. */
export function clearCompanyDatasetCache(): void {
  datasetPromise = null
}

export async function getCompanyDatasetMetadata(): Promise<DatasetMetadata> {
  return (await loadCompanyDataset()).metadata
}

export async function getCompanyDatasetValidation(): Promise<DatasetValidation> {
  return (await loadCompanyDataset()).validation
}

/** Loads the dataset and returns the records matching the (optional) filters. */
export async function getCompanyRecords(filters: SalesFilters = {}): Promise<SalesRecord[]> {
  return filterRecords((await loadCompanyDataset()).records, filters)
}
