/**
 * Verifies src/services/companyDataService.ts against the real CSV.
 *
 * Run with:  npm run verify:data
 *
 * The service is loaded through Vite's SSR loader (same TypeScript + `?raw`
 * handling as the app). Expected values come from an independent, hand-written
 * CSV reader in this file, so the service is not checked against itself.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const csvPath = resolve(root, 'src/data/caelix-airline-sales.csv')
const csvText = readFileSync(csvPath, 'utf8')

/* ----------------------- independent reference reader ----------------------- */

function splitCsvLine(line) {
  const out = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else quoted = false
      } else cur += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out
}

const num = (s) => Number(s.replace(/[$,]/g, ''))
const cents = (s) => Math.round(num(s) * 100)

const lines = csvText.replace(/^\uFEFF/, '').split(/\r?\n/)
const headerLine = lines.findIndex((l) => l.startsWith('Period_Start,'))
const ref = lines
  .slice(headerLine + 1)
  .map(splitCsvLine)
  .filter((cells) => cells.some((c) => c.trim() !== ''))
  .map((c) => ({
    date: c[0], year: num(c[1]), month: c[2], monthNumber: num(c[3]), airline: c[4],
    leg: c[5], origin: c[6], destination: c[7], legName: c[8], cabin: c[9],
    passengers: num(c[10]), base: cents(c[11]), tax: cents(c[12]), revenue: cents(c[13]),
  }))

const sum = (rows, key) => rows.reduce((t, r) => t + r[key], 0)
const uniq = (rows, key) => [...new Set(rows.map((r) => r[key]))].sort((a, b) => (a > b ? 1 : -1))

/* --------------------------------- harness ---------------------------------- */

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.message.split('\n')[0]}`)
  }
}
const section = (title) => console.log(`\n${title}`)

/* ---------------------------------- run ------------------------------------- */

const server = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'error',
  server: { middlewareMode: true },
  optimizeDeps: { noDiscovery: true },
})

try {
  const svc = await server.ssrLoadModule('/src/services/companyDataService.ts')

  /* 1. Loading, columns, record count */
  section('1. Loading and validation')
  const dataset = await svc.loadCompanyDataset()
  const { validation: v, metadata: m, records } = dataset

  check('CSV loads successfully', () => assert.ok(dataset && records))
  check('2,304 records parsed', () => assert.equal(records.length, 2304))
  check('reference reader also finds 2,304 rows', () => assert.equal(ref.length, 2304))
  check('0 invalid records', () => assert.equal(v.invalidRecordCount, 0))
  check('valid + invalid = data rows', () =>
    assert.equal(v.validRecordCount + v.invalidRecordCount, v.totalDataRows))
  check('all 14 columns recognized', () => {
    assert.equal(v.columns.required.length, 14)
    assert.deepEqual(v.columns.missing, [])
    assert.deepEqual(v.columns.unexpected, [])
    assert.equal(v.columns.found.length, 14)
  })
  check('record count matches expected', () => assert.equal(v.recordCountMatchesExpected, true))
  check('dataset reported as valid', () => assert.equal(v.isValid, true))
  check('no parser errors', () => assert.deepEqual(v.parseErrors, []))

  /* 2. Intro rows */
  section('2. Introductory rows excluded')
  check('header detected on row 4 (3 intro rows)', () => {
    assert.equal(v.headerRowNumber, 4)
    assert.equal(v.introRowsSkipped, 3)
  })
  check('intro text captured, not treated as data', () => {
    assert.match(v.introRows[0], /CAELIX/)
    assert.ok(records.every((r) => !/CAELIX|Synthetic/i.test(r.airline)))
    assert.equal(records[0].sourceRow, 5)
  })

  /* 3. Conversions */
  section('3. Numeric and date conversion')
  const first = records[0]
  check('first record converted correctly', () => {
    assert.equal(first.periodStartIso, '2023-01-01')
    assert.ok(first.periodStart instanceof Date)
    assert.equal(first.year, 2023)
    assert.equal(first.monthNumber, 1)
    assert.equal(first.passengers, 124)
    assert.equal(first.baseFareUsd, 69091.41)
    assert.equal(first.taxesUsd, 7600.06)
    assert.equal(first.totalRevenueUsd, 76691.47)
  })
  check('original text preserved in raw', () => {
    assert.equal(first.raw.Year, '2,023')
    assert.equal(first.raw.Base_Fare_USD, '$69,091.41')
    assert.equal(first.raw.Period_Start, '01-Jan-2023')
    assert.equal(first.raw.Leg_Name, 'Dubai–London')
  })
  check('every numeric field is a finite number', () =>
    assert.ok(records.every((r) =>
      [r.year, r.monthNumber, r.passengers, r.baseFareUsd, r.taxesUsd, r.totalRevenueUsd]
        .every((n) => typeof n === 'number' && Number.isFinite(n)))))
  check('every record matches the reference reader', () => {
    records.forEach((r, i) => {
      const e = ref[i]
      assert.equal(r.airline, e.airline)
      assert.equal(r.year, e.year)
      assert.equal(r.passengers, e.passengers)
      assert.equal(Math.round(r.baseFareUsd * 100), e.base)
      assert.equal(Math.round(r.taxesUsd * 100), e.tax)
      assert.equal(Math.round(r.totalRevenueUsd * 100), e.revenue)
    })
  })

  /* 4. Metadata */
  section('4. Metadata (generated from data)')
  check('totalRecords', () => assert.equal(m.totalRecords, ref.length))
  check('airlines', () => assert.deepEqual(m.airlines, uniq(ref, 'airline')))
  check('routes', () => assert.deepEqual(m.routes.map((r) => r.leg), uniq(ref, 'leg')))
  check('origins and destinations', () => {
    assert.deepEqual(m.origins, uniq(ref, 'origin'))
    assert.deepEqual(m.destinations, uniq(ref, 'destination'))
  })
  check('cabins', () => assert.deepEqual(m.cabins, uniq(ref, 'cabin')))
  check('years', () => assert.deepEqual(m.years, [...new Set(ref.map((r) => r.year))].sort()))
  check('12 months in calendar order', () => {
    assert.equal(m.months.length, 12)
    assert.deepEqual(m.months.map((x) => x.monthNumber), [1,2,3,4,5,6,7,8,9,10,11,12])
  })
  check('date range', () => {
    assert.equal(m.dateRange.min, '2023-01-01')
    assert.equal(m.dateRange.max, '2026-12-01')
  })
  check('numeric metrics', () => {
    assert.deepEqual(m.numericMetrics.map((x) => x.field),
      ['passengers', 'baseFareUsd', 'taxesUsd', 'totalRevenueUsd'])
    const pax = m.numericMetrics.find((x) => x.field === 'passengers')
    assert.equal(pax.total, sum(ref, 'passengers'))
    assert.equal(pax.min, Math.min(...ref.map((r) => r.passengers)))
    assert.equal(pax.max, Math.max(...ref.map((r) => r.passengers)))
  })

  /* 5. Filtering */
  section('5. Filtering')
  const A = m.airlines[0]
  const R = m.routes[0]
  const O = m.origins[0]
  const D = m.destinations[0]
  const C = m.cabins[0]
  const Y = m.years[1]
  const count = (pred) => ref.filter(pred).length

  check('no filters returns everything', () => {
    assert.equal(svc.filterRecords(records).length, 2304)
    assert.equal(svc.filterRecords(records, {}).length, 2304)
  })
  check('by airline', () => assert.equal(svc.filterByAirline(records, A).length, count((r) => r.airline === A)))
  check('by route code', () => assert.equal(svc.filterByRoute(records, R.leg).length, count((r) => r.leg === R.leg)))
  check('by route name', () => assert.equal(svc.filterByRoute(records, R.legName).length, count((r) => r.leg === R.leg)))
  check('by origin', () => assert.equal(svc.filterByOrigin(records, O).length, count((r) => r.origin === O)))
  check('by destination', () => assert.equal(svc.filterByDestination(records, D).length, count((r) => r.destination === D)))
  check('by cabin', () => assert.equal(svc.filterByCabin(records, C).length, count((r) => r.cabin === C)))
  check('by year', () => assert.equal(svc.filterByYear(records, Y).length, count((r) => r.year === Y)))
  check('by month number / name / abbreviation', () => {
    const expected = count((r) => r.monthNumber === 3)
    assert.equal(svc.filterByMonth(records, 3).length, expected)
    assert.equal(svc.filterByMonth(records, 'March').length, expected)
    assert.equal(svc.filterByMonth(records, 'mar').length, expected)
  })
  check('case-insensitive text', () =>
    assert.equal(svc.filterByAirline(records, A.toUpperCase()).length, count((r) => r.airline === A)))
  check('multiple values (arrays)', () =>
    assert.equal(svc.filterByYear(records, [2023, 2024]).length, count((r) => r.year === 2023 || r.year === 2024)))
  check('combined filters', () => {
    const got = svc.filterRecords(records, { airline: A, route: R.leg, cabin: C, year: Y, month: 'June' })
    const want = count((r) => r.airline === A && r.leg === R.leg && r.cabin === C && r.year === Y && r.monthNumber === 6)
    assert.equal(got.length, want)
    assert.ok(want > 0)
  })
  check('unmatched filter returns empty', () =>
    assert.equal(svc.filterByAirline(records, 'No Such Airline').length, 0))

  /* 6. Aggregation */
  section('6. Aggregation')
  const totals = svc.calculateTotals(records)
  check('total passengers', () => assert.equal(svc.getTotalPassengers(records), sum(ref, 'passengers')))
  check('total base fare', () => assert.equal(Math.round(svc.getTotalBaseFare(records) * 100), sum(ref, 'base')))
  check('total taxes', () => assert.equal(Math.round(svc.getTotalTaxes(records) * 100), sum(ref, 'tax')))
  check('total revenue', () => assert.equal(Math.round(svc.getTotalRevenue(records) * 100), sum(ref, 'revenue')))
  check('average revenue per passenger', () =>
    assert.equal(svc.getAverageRevenuePerPassenger(records),
      Math.round(sum(ref, 'revenue') / sum(ref, 'passengers')) / 100))
  check('average is null when there are no passengers', () =>
    assert.equal(svc.getAverageRevenuePerPassenger([]), null))

  const groupChecks = [
    ['revenue by airline', svc.getRevenueByAirline(records), 'airline', 'revenue'],
    ['revenue by route', svc.getRevenueByRoute(records), 'leg', 'revenue'],
    ['revenue by cabin', svc.getRevenueByCabin(records), 'cabin', 'revenue'],
    ['revenue by year', svc.getRevenueByYear(records), 'year', 'revenue'],
    ['revenue by month', svc.getRevenueByMonth(records), 'monthNumber', 'revenue'],
    ['passengers by airline', svc.getPassengersByAirline(records), 'airline', 'passengers'],
    ['passengers by route', svc.getPassengersByRoute(records), 'leg', 'passengers'],
  ]
  for (const [name, groups, refKey, metric] of groupChecks) {
    check(name, () => {
      assert.equal(groups.length, uniq(ref, refKey).length)
      for (const g of groups) {
        const rows = ref.filter((r) => String(r[refKey]) === g.key)
        if (metric === 'revenue') assert.equal(Math.round(g.totalRevenueUsd * 100), sum(rows, 'revenue'))
        else assert.equal(g.totalPassengers, sum(rows, 'passengers'))
      }
      // groups must add up to the grand total
      assert.equal(groups.reduce((t, g) => t + g.totalPassengers, 0), totals.totalPassengers)
      assert.equal(Math.round(groups.reduce((t, g) => t + g.totalRevenueUsd * 100, 0)), sum(ref, 'revenue'))
    })
  }
  check('revenue groups sorted high to low; passengers sorted high to low', () => {
    const r = svc.getRevenueByAirline(records).map((g) => g.totalRevenueUsd)
    assert.deepEqual(r, [...r].sort((a, b) => b - a))
    const p = svc.getPassengersByRoute(records).map((g) => g.totalPassengers)
    assert.deepEqual(p, [...p].sort((a, b) => b - a))
  })
  check('year-month grouping covers every period', () =>
    assert.equal(svc.getRevenueByYearMonth(records).length, new Set(ref.map((r) => `${r.year}-${r.monthNumber}`)).size))
  check('aggregates respect filters', () => {
    const subset = svc.filterRecords(records, { airline: A, year: Y })
    const rows = ref.filter((r) => r.airline === A && r.year === Y)
    assert.equal(svc.getTotalPassengers(subset), sum(rows, 'passengers'))
    assert.equal(Math.round(svc.getTotalRevenue(subset) * 100), sum(rows, 'revenue'))
  })
  check('Economy vs Business comparison', () => {
    const cmp = svc.compareEconomyVsBusiness(records)
    const eco = ref.filter((r) => r.cabin === 'Economy')
    const biz = ref.filter((r) => r.cabin === 'Business')
    assert.equal(Math.round(cmp.economy.totalRevenueUsd * 100), sum(eco, 'revenue'))
    assert.equal(Math.round(cmp.business.totalRevenueUsd * 100), sum(biz, 'revenue'))
    assert.equal(cmp.economy.totalPassengers, sum(eco, 'passengers'))
    assert.equal(cmp.business.totalPassengers, sum(biz, 'passengers'))
    assert.equal(Math.round(cmp.revenueDifferenceUsd * 100), sum(biz, 'revenue') - sum(eco, 'revenue'))
    assert.ok(Math.abs(cmp.economyRevenueSharePercent + cmp.businessRevenueSharePercent - 100) < 0.011)
    assert.deepEqual(cmp.otherCabins, [])
  })

  /* 7. Caching */
  section('7. Caching')
  svc.clearCompanyDatasetCache()
  const before = svc.getCompanyDatasetParseCount()
  const [a, b, c] = await Promise.all([svc.loadCompanyDataset(), svc.loadCompanyDataset(), svc.loadCompanyDataset()])
  const d = await svc.loadCompanyDataset()
  await svc.getCompanyDatasetMetadata()
  await svc.getCompanyRecords({ year: Y })
  check('one parse for 3 concurrent + 3 later calls', () => assert.equal(svc.getCompanyDatasetParseCount() - before, 1))
  check('same dataset object returned each time', () => assert.ok(a === b && b === c && c === d))

  /* 8. Error handling (fixtures derived from the real file) */
  section('8. Error handling')
  const bad = (fn) => assert.throws(fn, (e) => e.name === 'CompanyDataError')
  check('empty CSV throws a CompanyDataError', () => bad(() => svc.parseCompanyCsv('   ')))
  check('no header row throws a CompanyDataError', () => bad(() => svc.parseCompanyCsv('a,b,c\n1,2,3\n')))
  check('missing column is reported by name', () => {
    const broken = csvText.replace('Total_Revenue_USD', 'Revenue')
    assert.throws(() => svc.parseCompanyCsv(broken), (e) =>
      e.name === 'CompanyDataError' && e.message.includes('Total_Revenue_USD'))
  })
  check('invalid number is reported, not silently dropped', () => {
    const broken = csvText.replace('Economy,124,', 'Economy,abc,')
    const ds = svc.parseCompanyCsv(broken)
    assert.equal(ds.validation.invalidRecordCount, 1)
    assert.equal(ds.validation.validRecordCount, 2303)
    assert.equal(ds.invalidRecords[0].sourceRow, 5)
    assert.equal(ds.invalidRecords[0].errors[0].code, 'INVALID_NUMBER')
    assert.equal(ds.validation.isValid, false)
    assert.equal(ds.validation.recordCountMatchesExpected, false)
  })
  check('invalid date is reported', () => {
    const ds = svc.parseCompanyCsv(csvText.replace('01-Jan-2023', '32-Foo-2023'))
    assert.ok(ds.invalidRecords.some((r) => r.errors.some((e) => e.code === 'INVALID_DATE')))
  })
  check('blank rows are skipped and counted', () => {
    const ds = svc.parseCompanyCsv(csvText + '\n,,,,,,,,,,,,,\n\n')
    assert.equal(ds.records.length, 2304)
    assert.ok(ds.validation.emptyRowsSkipped >= 2)
  })
  check('UTF-8 BOM and Windows line endings are handled', () => {
    const ds = svc.parseCompanyCsv('\uFEFF' + csvText.replace(/\r?\n/g, '\r\n'))
    assert.equal(ds.records.length, 2304)
  })
  check('short-count dataset is flagged against the expected 2,304', () => {
    const ds = svc.parseCompanyCsv(lines.slice(0, headerLine + 1 + 100).join('\n'))
    assert.equal(ds.records.length, 100)
    assert.equal(ds.validation.recordCountMatchesExpected, false)
    assert.equal(ds.validation.isValid, false)
  })

  /* ---------------------------- report ---------------------------- */
  section('Report')
  console.log(`  ${v.summary}`)
  console.log(`  Airlines     : ${m.airlines.join(', ')}`)
  console.log(`  Routes (${m.routes.length})   : ${m.routes.map((r) => r.leg).join(', ')}`)
  console.log(`  Origins      : ${m.origins.join(', ')}`)
  console.log(`  Destinations : ${m.destinations.join(', ')}`)
  console.log(`  Cabins       : ${m.cabins.join(', ')}`)
  console.log(`  Years        : ${m.years.join(', ')}`)
  console.log(`  Date range   : ${m.dateRange.min} -> ${m.dateRange.max}`)
  console.log(`  Metrics      :`)
  for (const x of m.numericMetrics) {
    console.log(`    ${x.column.padEnd(18)} min=${x.min} max=${x.max} total=${x.total.toLocaleString('en-US')} avg=${x.average}`)
  }
  console.log(`  Warnings     : ${v.warningCount} ${JSON.stringify(v.issueCountsByCode)}`)
  console.log(`  Totals       : ${totals.totalPassengers.toLocaleString('en-US')} passengers, ` +
    `$${totals.totalRevenueUsd.toLocaleString('en-US')} revenue, ` +
    `$${totals.averageRevenuePerPassengerUsd} avg/passenger`)
} finally {
  await server.close()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
