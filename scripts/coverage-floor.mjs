/**
 * The coverage floor: parsing lcov, holding a measurement to the committed floor, raising the floor, and
 * comparing two floors. Pure functions; scripts/coverage.mjs does the running and the reading.
 *
 * A metric is a pair of counts, { covered, total }, compared as a fraction without division. A fraction of
 * zero over zero counts as complete, so a floor entry cannot be emptied to 0/0 to hide a drop. Every floor
 * is validated before it is compared, because a malformed entry compares as "not below" in both directions.
 */

export const METRICS = ['lines', 'branches', 'functions']

export const TEST_FLAGS = ['--experimental-test-module-mocks']
export const TEST_FILES = 'tests/*.test.mjs'
export const SOURCE_GLOB = 'src/**/*.{ts,tsx,mts,cts}'
export const SOURCE_PATTERN = /\.(?:ts|tsx|mts|cts)$/

const LCOV_FIELDS = {
  LH: ['lines', 'covered'],
  LF: ['lines', 'total'],
  BRH: ['branches', 'covered'],
  BRF: ['branches', 'total'],
  FNH: ['functions', 'covered'],
  FNF: ['functions', 'total'],
}

const COMMITTED_FLOOR = 'coverage-floor.json'
const BASE_FLOOR = `base ${COMMITTED_FLOOR}`

const complete = metric => (metric.total === 0 ? { covered: 1, total: 1 } : metric)

const below = (metric, other) => {
  const a = complete(metric)
  const b = complete(other)
  return a.covered * b.total < b.covered * a.total
}

const larger = (a, b) => (below(a, b) ? b : a)

const percent = metric => (metric.total === 0 ? 100 : (100 * metric.covered) / metric.total).toFixed(2)

const show = metric => `${metric.covered}/${metric.total} (${percent(metric)}%)`

const sorted = names => [...names].sort()

const byPath = entries => Object.fromEntries(sorted(Object.keys(entries)).map(path => [path, entries[path]]))

const each = make => Object.fromEntries(METRICS.map(metric => [metric, make(metric)]))

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)

const hasExactly = (record, keys) => isRecord(record) && Object.keys(record).length === keys.length && keys.every(key => key in record)

const isCount = value => Number.isSafeInteger(value) && value >= 0

const describe = value => JSON.stringify(value) ?? 'nothing'

const metricProblems = (label, where, metrics) => hasExactly(metrics, METRICS)
  ? METRICS
    .filter(metric => !(hasExactly(metrics[metric], ['covered', 'total'])
      && isCount(metrics[metric].covered) && isCount(metrics[metric].total) && metrics[metric].covered <= metrics[metric].total))
    .map(metric => `${label} ${where} ${metric}: expected { covered, total } as non-negative integers with covered <= total, got ${describe(metrics[metric])}`)
  : [`${label} ${where}: expected exactly ${METRICS.join(', ')}, got ${describe(metrics)}`]

const validateFloor = (floor, label) => {
  if (!isRecord(floor)) return [`${label}: expected an object, got ${describe(floor)}`]
  return [
    ...metricProblems(label, 'overall', floor.overall),
    ...isRecord(floor.files)
      ? Object.entries(floor.files).flatMap(([path, metrics]) => metricProblems(label, path, metrics))
      : [`${label} files: expected an object keyed by path, got ${describe(floor.files)}`],
    ...Array.isArray(floor.unmeasured) && floor.unmeasured.every(path => typeof path === 'string')
      ? []
      : [`${label} unmeasured: expected an array of paths, got ${describe(floor.unmeasured)}`],
  ]
}

export const parseLcov = text => {
  const files = {}
  let file
  for (const row of text.split('\n')) {
    const colon = row.indexOf(':')
    const key = colon < 0 ? row : row.slice(0, colon)
    const value = row.slice(colon + 1)
    if (key === 'SF') {
      if (value in files) throw new Error(`lcov has two records for ${value}`)
      file = each(() => ({ covered: undefined, total: undefined }))
      files[value] = file
    } else if (key in LCOV_FIELDS && file !== undefined) {
      const [metric, part] = LCOV_FIELDS[key]
      file[metric][part] = Number(value)
    }
  }
  for (const [path, file] of Object.entries(files)) {
    for (const metric of METRICS) {
      if (!Number.isInteger(file[metric].covered) || !Number.isInteger(file[metric].total)) {
        throw new Error(`lcov record for ${path} lacks a ${metric} count`)
      }
    }
  }
  const sum = (metric, part) => Object.values(files).reduce((count, file) => count + file[metric][part], 0)
  const overall = each(metric => ({ covered: sum(metric, 'covered'), total: sum(metric, 'total') }))
  return { overall, files: byPath(files) }
}

export const formatFloor = floor => `${JSON.stringify({
  overall: floor.overall,
  files: byPath(floor.files),
  unmeasured: sorted(floor.unmeasured),
}, null, 2).replace(/\{\s+"covered": (\d+),\s+"total": (\d+)\s+\}/g, '{ "covered": $1, "total": $2 }')}\n`

const drops = (label, measured, floor, wording) => METRICS
  .filter(metric => below(measured[metric], floor[metric]))
  .map(metric => `${label} ${metric}: ${show(measured[metric])} ${wording} ${show(floor[metric])}`)

const regressions = (floor, measured) => [
  ...drops('overall', measured.overall, floor.overall, 'is below the floor'),
  ...Object.keys(measured.files).filter(path => path in floor.files).flatMap(path => drops(path, measured.files[path], floor.files[path], 'is below the floor')),
]

export const check = (floor, measured, sourceFiles) => {
  const invalid = validateFloor(floor, COMMITTED_FLOOR)
  if (invalid.length > 0) return invalid
  return [
    ...regressions(floor, measured),
    ...sourceFiles.flatMap(path => {
      const listed = floor.unmeasured.includes(path)
      if (!(path in measured.files)) {
        return listed ? [] : [`${path} is loaded by no test and is not listed as unmeasured`]
      }
      return [
        ...path in floor.files ? [] : [`${path} is measured but has no floor entry; run npm run coverage:raise`],
        ...listed ? [`${path} is listed as unmeasured but is measured now; run npm run coverage:raise`] : [],
      ]
    }),
    ...Object.keys(floor.files).filter(path => !sourceFiles.includes(path)).map(path => `${path} has a floor entry but is not a source file; run npm run coverage:raise`),
    ...floor.unmeasured.filter(path => !sourceFiles.includes(path)).map(path => `${path} is listed as unmeasured but is not a source file; edit coverage-floor.json`),
  ]
}

export const raise = (floor, measured, sourceFiles) => {
  const invalid = validateFloor(floor, COMMITTED_FLOOR)
  if (invalid.length > 0) return { failures: invalid }
  const failures = [
    ...regressions(floor, measured),
    ...sourceFiles
      .filter(path => !(path in measured.files) && !floor.unmeasured.includes(path))
      .map(path => `${path} is loaded by no test; test it instead of listing it as unmeasured`),
  ]
  if (failures.length > 0) return { failures }
  const files = Object.fromEntries(Object.entries(measured.files).map(([path, metrics]) => [
    path,
    path in floor.files ? each(metric => larger(metrics[metric], floor.files[path][metric])) : metrics,
  ]))
  return {
    failures,
    floor: {
      overall: each(metric => larger(measured.overall[metric], floor.overall[metric])),
      files: byPath(files),
      unmeasured: sorted(floor.unmeasured.filter(path => sourceFiles.includes(path) && !(path in measured.files))),
    },
  }
}

export const ratchet = (base, next, sourceFiles) => {
  const invalid = [...validateFloor(base, BASE_FLOOR), ...validateFloor(next, COMMITTED_FLOOR)]
  if (invalid.length > 0) return invalid
  return [
    ...drops('overall', next.overall, base.overall, 'dropped below the base floor'),
    ...Object.keys(base.files).filter(path => sourceFiles.includes(path)).flatMap(path => path in next.files
      ? drops(path, next.files[path], base.files[path], 'dropped below the base floor')
      : [`${path} lost its floor entry`]),
    ...next.unmeasured.filter(path => !base.unmeasured.includes(path)).map(path => `${path} became unmeasured`),
  ]
}
