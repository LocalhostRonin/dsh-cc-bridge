/**
 * The coverage floor: parsing lcov, holding a measurement to the committed floor, raising the floor, and
 * comparing two floors. Pure functions; scripts/coverage.mjs does the running and the reading.
 *
 * A metric is the count of what no test reaches, { uncovered }. Totals are not held: deleting covered code,
 * or a change in how many branch ranges V8 reports, moves them without leaving anything more untested. Every
 * floor is validated before it is compared, because a malformed entry compares as "not above" in both
 * directions.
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

const sorted = names => [...names].sort()

const byPath = entries => Object.fromEntries(sorted(Object.keys(entries)).map(path => [path, entries[path]]))

const each = make => Object.fromEntries(METRICS.map(metric => [metric, make(metric)]))

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)

const hasExactly = (record, keys) => isRecord(record) && Object.keys(record).length === keys.length && keys.every(key => key in record)

const isCount = value => Number.isSafeInteger(value) && value >= 0

const describe = value => JSON.stringify(value) ?? 'nothing'

const metricProblems = (label, where, metrics) => hasExactly(metrics, METRICS)
  ? METRICS
    .filter(metric => !(hasExactly(metrics[metric], ['uncovered']) && isCount(metrics[metric].uncovered)))
    .map(metric => `${label} ${where} ${metric}: expected { uncovered } as a non-negative integer, got ${describe(metrics[metric])}`)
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
      if (!isCount(file[metric].covered) || !isCount(file[metric].total)) {
        throw new Error(`lcov record for ${path} lacks a ${metric} count`)
      }
      if (file[metric].covered > file[metric].total) throw new Error(`lcov record for ${path} covers more ${metric} than it has`)
    }
  }
  const measured = Object.entries(files).map(([path, file]) => [path, each(metric => ({ uncovered: file[metric].total - file[metric].covered }))])
  const overall = each(metric => ({ uncovered: measured.reduce((count, [, file]) => count + file[metric].uncovered, 0) }))
  return { overall, files: byPath(Object.fromEntries(measured)) }
}

export const formatFloor = floor => `${JSON.stringify({
  overall: floor.overall,
  files: byPath(floor.files),
  unmeasured: sorted(floor.unmeasured),
}, null, 2).replace(/\{\s+"uncovered": (\d+)\s+\}/g, '{ "uncovered": $1 }')}\n`

const rises = (label, measured, floor, wording) => METRICS
  .filter(metric => measured[metric].uncovered > floor[metric].uncovered)
  .map(metric => `${label} ${metric}: ${measured[metric].uncovered} uncovered ${wording} ${floor[metric].uncovered}`)

const regressions = (floor, measured) => [
  ...rises('overall', measured.overall, floor.overall, 'is above the floor of'),
  ...Object.keys(measured.files).filter(path => path in floor.files).flatMap(path => rises(path, measured.files[path], floor.files[path], 'is above the floor of')),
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
  return {
    failures,
    floor: {
      overall: measured.overall,
      files: byPath(measured.files),
      unmeasured: sorted(floor.unmeasured.filter(path => sourceFiles.includes(path) && !(path in measured.files))),
    },
  }
}

const legacyEntry = entry => hasExactly(entry, ['covered', 'total']) && isCount(entry.covered) && isCount(entry.total) && entry.covered <= entry.total
  ? { uncovered: entry.total - entry.covered }
  : entry

const legacyMetrics = metrics => isRecord(metrics)
  ? Object.fromEntries(Object.entries(metrics).map(([metric, entry]) => [metric, legacyEntry(entry)]))
  : metrics

// Floors written before { uncovered } held { covered, total }. A base from that time is read as uncovered counts;
// delete this reader once no revision a ratchet is held against predates the format.
const readLegacyBase = base => isRecord(base)
  ? {
    ...base,
    overall: legacyMetrics(base.overall),
    files: isRecord(base.files) ? Object.fromEntries(Object.entries(base.files).map(([path, metrics]) => [path, legacyMetrics(metrics)])) : base.files,
  }
  : base

export const ratchet = (committedBase, next, sourceFiles) => {
  const base = readLegacyBase(committedBase)
  const invalid = [...validateFloor(base, BASE_FLOOR), ...validateFloor(next, COMMITTED_FLOOR)]
  if (invalid.length > 0) return invalid
  return [
    ...rises('overall', next.overall, base.overall, 'is above the base floor of'),
    ...Object.keys(base.files).filter(path => sourceFiles.includes(path)).flatMap(path => path in next.files
      ? rises(path, next.files[path], base.files[path], 'is above the base floor of')
      : [`${path} lost its floor entry`]),
    ...next.unmeasured.filter(path => !base.unmeasured.includes(path)).map(path => `${path} became unmeasured`),
  ]
}
