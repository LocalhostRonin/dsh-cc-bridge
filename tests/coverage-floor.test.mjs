/**
 * The coverage floor: lcov parsing, the check against the committed floor, raising it, the ratchet that
 * stops it falling between two commits, and the committed floor file itself.
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  SOURCE_PATTERN, TEST_FILES, TEST_FLAGS, check, formatFloor, parseLcov, raise, ratchet,
} from '../scripts/coverage-floor.mjs'

const TEST_TIMEOUT_MS = 3000
const test = (name, body, timeout = TEST_TIMEOUT_MS) => nodeTest(name, { timeout }, body)

const ROOT = resolve(import.meta.dirname, '..')

const at = (lines, branches, functions) => ({
  lines: { uncovered: lines },
  branches: { uncovered: branches },
  functions: { uncovered: functions },
})

const legacyAt = (lines, branches, functions) => ({
  lines: { covered: lines[0], total: lines[1] },
  branches: { covered: branches[0], total: branches[1] },
  functions: { covered: functions[0], total: functions[1] },
})

const LCOV = `TN:
SF:src/a.ts
FN:1,one
FNF:6
FNH:6
BRDA:1,0,0,1
BRF:30
BRH:30
LF:60
LH:60
end_of_record
SF:src/b.ts
FNF:4
FNH:3
BRF:20
BRH:10
LF:40
LH:30
end_of_record
`

const lcovOf = (lines, branches, functions) => `SF:src/a.ts
FNF:${functions[1]}
FNH:${functions[0]}
BRF:${branches[1]}
BRH:${branches[0]}
LF:${lines[1]}
LH:${lines[0]}
end_of_record
`

const SOURCES = ['src/a.ts', 'src/b.ts', 'src/c.ts']

const floor = () => ({
  overall: at(10, 10, 1),
  files: { 'src/a.ts': at(0, 0, 0), 'src/b.ts': at(10, 10, 1) },
  unmeasured: ['src/c.ts'],
})

const legacyFloor = () => ({
  overall: legacyAt([90, 100], [40, 50], [9, 10]),
  files: { 'src/a.ts': legacyAt([60, 60], [30, 30], [6, 6]), 'src/b.ts': legacyAt([30, 40], [10, 20], [3, 4]) },
  unmeasured: ['src/c.ts'],
})

const measuredAtFloor = () => ({ overall: floor().overall, files: floor().files })

test('lcov is read into per-file uncovered counts and their sum', () => {
  assert.deepEqual(parseLcov(LCOV), measuredAtFloor())
})

test('an lcov with two records for one file, a record missing a count, or one covering more than it has, is refused', () => {
  assert.throws(() => parseLcov(`${LCOV}SF:src/a.ts\nend_of_record\n`), /two records for src\/a\.ts/)
  assert.throws(() => parseLcov(LCOV.replace('BRH:30\n', '')), /src\/a\.ts lacks a branches count/)
  assert.throws(() => parseLcov(LCOV.replace('LH:60', 'LH:61')), /src\/a\.ts covers more lines than it has/)
})

test('a measurement equal to the floor passes, and so does one with fewer uncovered', () => {
  assert.deepEqual(check(floor(), measuredAtFloor(), SOURCES), [])
  const better = measuredAtFloor()
  better.files['src/b.ts'] = at(0, 0, 0)
  better.overall = at(0, 0, 0)
  assert.deepEqual(check(floor(), better, SOURCES), [])
})

test('a metric with more uncovered than the floor fails, overall and per file, each naming its counts', () => {
  const worse = measuredAtFloor()
  worse.files['src/b.ts'].branches = { uncovered: 11 }
  worse.overall.branches = { uncovered: 11 }
  assert.deepEqual(check(floor(), worse, SOURCES), [
    'overall branches: 11 uncovered is above the floor of 10',
    'src/b.ts branches: 11 uncovered is above the floor of 10',
  ])
})

const rose = (metric, now, was) => ['overall', 'src/a.ts'].map(where => `${where} ${metric}: ${now} uncovered is above the floor of ${was}`)

const MEASURED_AGAINST_FLOOR = [
  {
    name: 'the branch ranges V8 reports shift by one and the same 3 stay uncovered (489/492 to 488/491)',
    floor: at(0, 3, 0),
    lcov: lcovOf([998, 998], [488, 491], [103, 103]),
    failures: [],
  },
  {
    name: 'covered branches are deleted and the same 3 stay uncovered (3 of 224 to 3 of 222)',
    floor: at(0, 3, 0),
    lcov: lcovOf([998, 998], [219, 222], [103, 103]),
    failures: [],
  },
  {
    name: 'uncovered falls as the total grows (489/492 to 491/493)',
    floor: at(0, 3, 0),
    lcov: lcovOf([998, 998], [491, 493], [103, 103]),
    failures: [],
  },
  {
    name: 'a branch goes untested and the total holds (489/492 to 488/492)',
    floor: at(0, 3, 0),
    lcov: lcovOf([998, 998], [488, 492], [103, 103]),
    failures: rose('branches', 4, 3),
  },
  {
    name: 'a branch goes untested as the total grows (489/492 to 489/493)',
    floor: at(0, 3, 0),
    lcov: lcovOf([998, 998], [489, 493], [103, 103]),
    failures: rose('branches', 4, 3),
  },
  {
    name: 'a line goes untested as the total grows (998/998 to 998/999)',
    floor: at(0, 3, 0),
    lcov: lcovOf([998, 999], [489, 492], [103, 103]),
    failures: rose('lines', 1, 0),
  },
]

test('the floor holds uncovered counts: totals moving with uncovered the same or lower pass, uncovered rising fails', () => {
  for (const row of MEASURED_AGAINST_FLOOR) {
    const held = { overall: row.floor, files: { 'src/a.ts': row.floor }, unmeasured: [] }
    assert.deepEqual(check(held, parseLcov(row.lcov), ['src/a.ts']), row.failures, row.name)
  }
})

test('a source file no test loads fails unless the floor lists it as unmeasured', () => {
  const skipped = measuredAtFloor()
  delete skipped.files['src/b.ts']
  assert.deepEqual(check(floor(), skipped, SOURCES), ['src/b.ts is loaded by no test and is not listed as unmeasured'])
  assert.deepEqual(check(floor(), measuredAtFloor(), SOURCES), [])
})

test('a file measured without a floor entry, or listed unmeasured while measured, fails', () => {
  const noEntry = floor()
  delete noEntry.files['src/b.ts']
  assert.deepEqual(check(noEntry, measuredAtFloor(), SOURCES), ['src/b.ts is measured but has no floor entry; run npm run coverage:raise'])
  const stale = floor()
  stale.unmeasured.push('src/b.ts')
  assert.deepEqual(check(stale, measuredAtFloor(), SOURCES), ['src/b.ts is listed as unmeasured but is measured now; run npm run coverage:raise'])
})

test('floor entries for files that are not sources fail', () => {
  const gone = floor()
  gone.files['src/gone.ts'] = at(0, 0, 0)
  gone.unmeasured.push('src/also-gone.ts')
  assert.deepEqual(check(gone, measuredAtFloor(), SOURCES), [
    'src/gone.ts has a floor entry but is not a source file; run npm run coverage:raise',
    'src/also-gone.ts is listed as unmeasured but is not a source file; edit coverage-floor.json',
  ])
})

test('raising lowers the uncovered counts to the measurement, per metric', () => {
  const measured = measuredAtFloor()
  measured.files['src/b.ts'].branches = { uncovered: 5 }
  measured.files['src/b.ts'].functions = { uncovered: 0 }
  measured.overall.branches = { uncovered: 5 }
  measured.overall.functions = { uncovered: 0 }
  const outcome = raise(floor(), measured, SOURCES)
  assert.deepEqual(outcome.failures, [])
  assert.deepEqual(outcome.floor.files['src/b.ts'], at(10, 5, 0))
  assert.deepEqual(outcome.floor.overall, at(10, 5, 0))
  assert.deepEqual(outcome.floor.files['src/a.ts'], floor().files['src/a.ts'])
  assert.deepEqual(outcome.floor.unmeasured, ['src/c.ts'])
})

test('raising leaves the floor as it was when only the totals move', () => {
  const moved = parseLcov(LCOV.replace('LF:40\nLH:30', 'LF:50\nLH:40').replace('BRF:30\nBRH:30', 'BRF:31\nBRH:31'))
  assert.deepEqual(moved, measuredAtFloor())
  const outcome = raise(floor(), moved, SOURCES)
  assert.deepEqual(outcome.failures, [])
  assert.equal(formatFloor(outcome.floor), formatFloor(floor()))
})

test('raising refuses a measurement with more uncovered than the floor, and writes nothing', () => {
  const worse = measuredAtFloor()
  worse.files['src/b.ts'].lines = { uncovered: 11 }
  const outcome = raise(floor(), worse, SOURCES)
  assert.deepEqual(outcome.failures, ['src/b.ts lines: 11 uncovered is above the floor of 10'])
  assert.equal(outcome.floor, undefined)
})

test('raising adds a new file, drops a deleted one and a file now measured, and refuses a new unmeasured one', () => {
  const measured = measuredAtFloor()
  measured.files['src/c.ts'] = at(5, 1, 0)
  const added = raise(floor(), measured, SOURCES)
  assert.deepEqual(added.failures, [])
  assert.deepEqual(added.floor.files['src/c.ts'], at(5, 1, 0))
  assert.deepEqual(added.floor.unmeasured, [])

  const deleted = floor()
  deleted.files['src/gone.ts'] = at(0, 0, 0)
  assert.deepEqual(Object.keys(raise(deleted, measuredAtFloor(), SOURCES).floor.files), ['src/a.ts', 'src/b.ts'])

  const refused = raise(floor(), measuredAtFloor(), [...SOURCES, 'src/d.ts'])
  assert.deepEqual(refused.failures, ['src/d.ts is loaded by no test; test it instead of listing it as unmeasured'])
})

test('a floor with no more uncovered than the base passes the ratchet, and one with fewer passes', () => {
  assert.deepEqual(ratchet(floor(), floor(), SOURCES), [])
  const lower = floor()
  lower.files['src/b.ts'].lines = { uncovered: 0 }
  lower.overall.lines = { uncovered: 0 }
  assert.deepEqual(ratchet(floor(), lower, SOURCES), [])
})

test('a floor with more uncovered overall or for one file fails the ratchet, naming the metric', () => {
  const higher = floor()
  higher.overall.lines = { uncovered: 11 }
  higher.files['src/a.ts'].functions = { uncovered: 1 }
  assert.deepEqual(ratchet(floor(), higher, SOURCES), [
    'overall lines: 11 uncovered is above the base floor of 10',
    'src/a.ts functions: 1 uncovered is above the base floor of 0',
  ])
})

test('a base floor still in { covered, total } is refused like any malformed floor, however little it left uncovered', () => {
  const failures = ratchet(legacyFloor(), floor(), SOURCES)
  assert.equal(failures.length, 9, failures.join('\n'))
  assert.ok(failures.every(failure => /^base coverage-floor\.json (overall|src\/[ab]\.ts) (lines|branches|functions): expected \{ uncovered \} as a non-negative integer, got \{"covered":\d+,"total":\d+\}$/.test(failure)), failures.join('\n'))
})

test('an entry still in { covered, total } is refused in the head floor by check, raise and ratchet', () => {
  const head = floor()
  head.overall.lines = { covered: 90, total: 100 }
  const want = /^coverage-floor\.json overall lines: expected \{ uncovered \} as a non-negative integer, got \{"covered":90,"total":100\}$/
  const failures = check(head, measuredAtFloor(), SOURCES)
  assert.equal(failures.length, 1, failures.join('\n'))
  assert.match(failures[0], want)
  const raised = raise(head, measuredAtFloor(), SOURCES)
  assert.equal(raised.floor, undefined)
  assert.equal(raised.failures.length, 1, raised.failures.join('\n'))
  assert.match(raised.failures[0], want)
  const ratcheted = ratchet(floor(), head, SOURCES)
  assert.equal(ratcheted.length, 1, ratcheted.join('\n'))
  assert.match(ratcheted[0], want)
})

const MALFORMED_COUNTS = {
  'an empty entry': {},
  'a null count': { uncovered: null },
  'a negative count': { uncovered: -1 },
  'a fraction': { uncovered: 0.5 },
  'a string count': { uncovered: '1' },
  'a count past the safe integers': { uncovered: 1e308 },
  'an extra key': { uncovered: 1, spare: 1 },
  'a half-migrated entry': { uncovered: 2, covered: 98, total: 100 },
  'a bare number': 90,
  'a legacy entry missing its total': { covered: 90 },
  'legacy counts with covered above total': { covered: 101, total: 100 },
  'legacy sign-flipped counts': { covered: -90, total: -100 },
  'legacy negative counts with covered below total': { covered: -100, total: -90 },
  'legacy string counts': { covered: '90', total: '100' },
  'legacy counts with an extra key': { covered: 90, total: 100, spare: 1 },
}

const COMMITTED = 'coverage-floor.json'

test('a floor entry that is not a non-negative integer uncovered count is refused by check, raise and both sides of the ratchet', () => {
  for (const [name, entry] of Object.entries(MALFORMED_COUNTS)) {
    const overall = floor()
    overall.overall.lines = entry
    const perFile = floor()
    perFile.files['src/b.ts'].functions = entry
    const want = (where, label = COMMITTED) => new RegExp(`^${label.replaceAll('.', '\\.')} ${where}: expected \\{ uncovered \\} as a non-negative integer, got `)

    for (const [bad, where] of [[overall, 'overall lines'], [perFile, 'src/b\\.ts functions']]) {
      const failures = check(bad, measuredAtFloor(), SOURCES)
      assert.equal(failures.length, 1, `check, ${name}: ${failures}`)
      assert.match(failures[0], want(where), `check, ${name}`)
      const raised = raise(bad, measuredAtFloor(), SOURCES)
      assert.equal(raised.floor, undefined, `raise, ${name}`)
      assert.equal(raised.failures.length, 1, `raise, ${name}: ${raised.failures}`)
      assert.match(raised.failures[0], want(where), `raise, ${name}`)
      const asNext = ratchet(floor(), bad, SOURCES)
      assert.equal(asNext.length, 1, `ratchet next, ${name}: ${asNext}`)
      assert.match(asNext[0], want(where), `ratchet next, ${name}`)
      const asBase = ratchet(bad, floor(), SOURCES)
      assert.equal(asBase.length, 1, `ratchet base, ${name}: ${asBase}`)
      assert.match(asBase[0], want(where, `base ${COMMITTED}`), `ratchet base, ${name}`)
    }
  }
})

test('a floor with every entry emptied cannot hold a rise, so a measurement above the old floor is no longer excused', () => {
  const emptied = floor()
  for (const metric of ['lines', 'branches', 'functions']) {
    emptied.overall[metric] = {}
    emptied.files['src/b.ts'][metric] = {}
  }
  const worse = measuredAtFloor()
  worse.files['src/b.ts'].lines = { uncovered: 20 }
  worse.overall.lines = { uncovered: 20 }
  const failures = check(emptied, worse, SOURCES)
  assert.equal(failures.length, 6)
  assert.ok(failures.every(failure => /^coverage-floor\.json (overall|src\/b\.ts) (lines|branches|functions): expected /.test(failure)), failures.join('\n'))
  assert.equal(ratchet(floor(), emptied, SOURCES).length, 6)
})

test('a floor missing a metric, an entry, or its lists, or with an unknown metric, is refused and named', () => {
  const noMetric = floor()
  delete noMetric.files['src/a.ts'].branches
  assert.deepEqual(check(noMetric, measuredAtFloor(), SOURCES), [
    'coverage-floor.json src/a.ts: expected exactly lines, branches, functions, got {"lines":{"uncovered":0},"functions":{"uncovered":0}}',
  ])
  const extraMetric = floor()
  extraMetric.overall.statements = { uncovered: 1 }
  assert.match(check(extraMetric, measuredAtFloor(), SOURCES)[0], /^coverage-floor\.json overall: expected exactly lines, branches, functions, got /)
  const noOverall = floor()
  delete noOverall.overall
  assert.deepEqual(check(noOverall, measuredAtFloor(), SOURCES), ['coverage-floor.json overall: expected exactly lines, branches, functions, got nothing'])
  const noFiles = floor()
  noFiles.files = null
  assert.deepEqual(check(noFiles, measuredAtFloor(), SOURCES), ['coverage-floor.json files: expected an object keyed by path, got null'])
  const badList = floor()
  badList.unmeasured = ['src/c.ts', 3]
  assert.deepEqual(check(badList, measuredAtFloor(), SOURCES), ['coverage-floor.json unmeasured: expected an array of paths, got ["src/c.ts",3]'])
  assert.deepEqual(ratchet(null, floor(), SOURCES), ['base coverage-floor.json: expected an object, got null'])
})

test('a lost floor entry fails the ratchet only while the file still exists', () => {
  const lost = floor()
  delete lost.files['src/b.ts']
  assert.deepEqual(ratchet(floor(), lost, SOURCES), ['src/b.ts lost its floor entry'])
  assert.deepEqual(ratchet(floor(), lost, ['src/a.ts', 'src/c.ts']), [])
})

test('a file added to unmeasured fails the ratchet', () => {
  const grown = floor()
  grown.unmeasured.push('src/b.ts')
  assert.deepEqual(ratchet(floor(), grown, SOURCES), ['src/b.ts became unmeasured'])
})

test('the committed floor is in the form raising writes', () => {
  const text = readFileSync(join(ROOT, 'coverage-floor.json'), 'utf8')
  assert.equal(formatFloor(JSON.parse(text)), text)
})

test('the committed floor accounts for every source file exactly once', () => {
  const committed = JSON.parse(readFileSync(join(ROOT, 'coverage-floor.json'), 'utf8'))
  const sources = readdirSync(join(ROOT, 'src'), { recursive: true }).filter(path => SOURCE_PATTERN.test(path)).map(path => `src/${path}`).sort()
  assert.deepEqual([...Object.keys(committed.files), ...committed.unmeasured].sort(), sources)
})

test('npm test runs the same files and flags as the coverage run', () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(scripts.test, `node ${[...TEST_FLAGS, '--test', TEST_FILES].join(' ')}`)
})

test('the ratchet command refuses a floor with more uncovered and accepts the committed one, and refuses a base in { covered, total }', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-ratchet-'))
  try {
    cpSync(join(ROOT, 'scripts'), join(dir, 'scripts'), { recursive: true })
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'a.ts'), '')
    const committed = floor()
    committed.unmeasured = []
    delete committed.files['src/b.ts']
    committed.overall = structuredClone(committed.files['src/a.ts'])
    const legacy = legacyAt([60, 60], [30, 30], [6, 6])
    const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' })
    git('init', '--quiet')
    writeFileSync(join(dir, 'coverage-floor.json'), JSON.stringify({ overall: legacy, files: { 'src/a.ts': legacy }, unmeasured: [] }, null, 2))
    git('add', 'coverage-floor.json')
    git('commit', '--quiet', '-m', 'floor in covered and total')
    writeFileSync(join(dir, 'coverage-floor.json'), formatFloor(committed))
    git('add', 'coverage-floor.json')
    git('commit', '--quiet', '-m', 'floor in uncovered')
    const ratchetAt = rev => spawnSync(process.execPath, ['scripts/coverage.mjs', '--ratchet', rev], { cwd: dir, encoding: 'utf8' })

    const same = ratchetAt('HEAD')
    assert.equal(same.status, 0, same.stderr)
    const fromLegacy = ratchetAt('HEAD~1')
    assert.equal(fromLegacy.status, 1)
    assert.match(fromLegacy.stderr, /coverage: base coverage-floor\.json overall lines: expected \{ uncovered \} as a non-negative integer, got \{"covered":60,"total":60\}/)

    const raised = committed
    raised.files['src/a.ts'].branches = { uncovered: 1 }
    writeFileSync(join(dir, 'coverage-floor.json'), formatFloor(raised))
    const refused = ratchetAt('HEAD')
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /src\/a\.ts branches: 1 uncovered is above the base floor of 0/)

    const emptiedText = formatFloor(raised).replace(/"lines": \{ "uncovered": 0 \}/g, '"lines": {}')
    assert.match(emptiedText, /"lines": \{\}/)
    writeFileSync(join(dir, 'coverage-floor.json'), emptiedText)
    const malformed = ratchetAt('HEAD')
    assert.equal(malformed.status, 1)
    assert.match(malformed.stderr, /coverage: coverage-floor\.json overall lines: expected \{ uncovered \} as a non-negative integer, got \{\}/)

    const unknown = ratchetAt('no-such-rev')
    assert.equal(unknown.status, 1)
    assert.match(unknown.stderr, /no-such-rev is not a commit/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)

const coverageTempDirs = tmp => readdirSync(tmp).filter(name => name.startsWith('dsh-bridge-coverage-'))

test('the coverage run leaves no temporary directory behind, whether the tests pass or fail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-coverage-leak-'))
  try {
    cpSync(join(ROOT, 'scripts'), join(dir, 'scripts'), { recursive: true })
    mkdirSync(join(dir, 'src'))
    mkdirSync(join(dir, 'tests'))
    const tmp = join(dir, 'tmp')
    mkdirSync(tmp)
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a: number = 1\n')
    const unmeasured = { overall: at(0, 0, 0), files: { 'src/a.ts': at(0, 0, 0) }, unmeasured: [] }
    writeFileSync(join(dir, 'coverage-floor.json'), formatFloor(unmeasured))
    // NODE_TEST_CONTEXT would make the inner test run act as a subtest of this one and skip its reporters.
    const env = { ...process.env, TMPDIR: tmp }
    delete env.NODE_TEST_CONTEXT
    const run = () => spawnSync(process.execPath, ['scripts/coverage.mjs'], { cwd: dir, encoding: 'utf8', env })

    writeFileSync(join(dir, 'tests', 'a.test.mjs'), "import { test } from 'node:test'\nimport '../src/a.ts'\ntest('passes', () => {})\n")
    const passed = run()
    assert.equal(passed.status, 0, passed.stderr)
    assert.deepEqual(coverageTempDirs(tmp), [])

    writeFileSync(join(dir, 'tests', 'a.test.mjs'), "import { test } from 'node:test'\nimport '../src/a.ts'\ntest('fails', () => { throw new Error('on purpose') })\n")
    const failed = run()
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /coverage: the tests did not pass/)
    assert.deepEqual(coverageTempDirs(tmp), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)
