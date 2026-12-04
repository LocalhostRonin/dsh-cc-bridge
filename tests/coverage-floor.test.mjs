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

const SOURCES = ['src/a.ts', 'src/b.ts', 'src/c.ts']

const floor = () => ({
  overall: at([90, 100], [40, 50], [9, 10]),
  files: { 'src/a.ts': at([60, 60], [30, 30], [6, 6]), 'src/b.ts': at([30, 40], [10, 20], [3, 4]) },
  unmeasured: ['src/c.ts'],
})

const measuredAtFloor = () => ({ overall: floor().overall, files: floor().files })

test('lcov is read into per-file counts and their sum', () => {
  assert.deepEqual(parseLcov(LCOV), measuredAtFloor())
})

test('an lcov with two records for one file, or a record missing a count, is refused', () => {
  assert.throws(() => parseLcov(`${LCOV}SF:src/a.ts\nend_of_record\n`), /two records for src\/a\.ts/)
  assert.throws(() => parseLcov(LCOV.replace('BRH:30\n', '')), /src\/a\.ts lacks a branches count/)
})

test('a measurement equal to the floor passes, and so does one above it', () => {
  assert.deepEqual(check(floor(), measuredAtFloor(), SOURCES), [])
  const better = measuredAtFloor()
  better.files['src/b.ts'] = at([40, 40], [20, 20], [4, 4])
  better.overall = at([100, 100], [50, 50], [10, 10])
  assert.deepEqual(check(floor(), better, SOURCES), [])
})

test('a metric below the floor fails, overall and per file, each naming its counts', () => {
  const worse = measuredAtFloor()
  worse.files['src/b.ts'].branches = { covered: 9, total: 20 }
  worse.overall.branches = { covered: 39, total: 50 }
  assert.deepEqual(check(floor(), worse, SOURCES), [
    'overall branches: 39/50 (78.00%) is below the floor 40/50 (80.00%)',
    'src/b.ts branches: 9/20 (45.00%) is below the floor 10/20 (50.00%)',
  ])
})

test('more of the same coverage is not a drop, and new uncovered code is', () => {
  const grown = measuredAtFloor()
  grown.files['src/a.ts'].lines = { covered: 120, total: 120 }
  grown.overall.lines = { covered: 150, total: 160 }
  assert.deepEqual(check(floor(), grown, SOURCES), [])
  grown.files['src/a.ts'].lines = { covered: 60, total: 61 }
  assert.deepEqual(check(floor(), grown, SOURCES), [
    'src/a.ts lines: 60/61 (98.36%) is below the floor 60/60 (100.00%)',
  ])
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
  gone.files['src/gone.ts'] = at([1, 1], [1, 1], [1, 1])
  gone.unmeasured.push('src/also-gone.ts')
  assert.deepEqual(check(gone, measuredAtFloor(), SOURCES), [
    'src/gone.ts has a floor entry but is not a source file; run npm run coverage:raise',
    'src/also-gone.ts is listed as unmeasured but is not a source file; edit coverage-floor.json',
  ])
})

test('raising keeps the higher of the floor and the measurement, per metric', () => {
  const measured = measuredAtFloor()
  measured.files['src/b.ts'].branches = { covered: 15, total: 20 }
  measured.files['src/b.ts'].functions = { covered: 4, total: 4 }
  measured.overall.branches = { covered: 45, total: 50 }
  measured.overall.functions = { covered: 10, total: 10 }
  const outcome = raise(floor(), measured, SOURCES)
  assert.deepEqual(outcome.failures, [])
  assert.deepEqual(outcome.floor.files['src/b.ts'], at([30, 40], [15, 20], [4, 4]))
  assert.deepEqual(outcome.floor.overall, at([90, 100], [45, 50], [10, 10]))
  assert.deepEqual(outcome.floor.files['src/a.ts'], floor().files['src/a.ts'])
  assert.deepEqual(outcome.floor.unmeasured, ['src/c.ts'])
})

test('raising refuses a measurement below the floor, and writes nothing', () => {
  const worse = measuredAtFloor()
  worse.files['src/b.ts'].lines = { covered: 29, total: 40 }
  const outcome = raise(floor(), worse, SOURCES)
  assert.deepEqual(outcome.failures, ['src/b.ts lines: 29/40 (72.50%) is below the floor 30/40 (75.00%)'])
  assert.equal(outcome.floor, undefined)
})

test('raising adds a new file, drops a deleted one and a file now measured, and refuses a new unmeasured one', () => {
  const measured = measuredAtFloor()
  measured.files['src/c.ts'] = at([5, 10], [1, 2], [1, 1])
  const added = raise(floor(), measured, SOURCES)
  assert.deepEqual(added.failures, [])
  assert.deepEqual(added.floor.files['src/c.ts'], at([5, 10], [1, 2], [1, 1]))
  assert.deepEqual(added.floor.unmeasured, [])

  const deleted = floor()
  deleted.files['src/gone.ts'] = at([1, 1], [1, 1], [1, 1])
  assert.deepEqual(Object.keys(raise(deleted, measuredAtFloor(), SOURCES).floor.files), ['src/a.ts', 'src/b.ts'])

  const refused = raise(floor(), measuredAtFloor(), [...SOURCES, 'src/d.ts'])
  assert.deepEqual(refused.failures, ['src/d.ts is loaded by no test; test it instead of listing it as unmeasured'])
})

test('a floor no lower than the base passes the ratchet, and one that rose passes', () => {
  assert.deepEqual(ratchet(floor(), floor(), SOURCES), [])
  const higher = floor()
  higher.files['src/b.ts'].lines = { covered: 40, total: 40 }
  higher.overall.lines = { covered: 100, total: 100 }
  assert.deepEqual(ratchet(floor(), higher, SOURCES), [])
})

test('a floor lowered overall or for one file fails the ratchet, naming the metric', () => {
  const lower = floor()
  lower.overall.lines = { covered: 89, total: 100 }
  lower.files['src/a.ts'].functions = { covered: 5, total: 6 }
  assert.deepEqual(ratchet(floor(), lower, SOURCES), [
    'overall lines: 89/100 (89.00%) dropped below the base floor 90/100 (90.00%)',
    'src/a.ts functions: 5/6 (83.33%) dropped below the base floor 6/6 (100.00%)',
  ])
})

test('zero over zero counts as complete: emptying an entry is no drop for the ratchet, and the check then asks for it all', () => {
  const emptied = floor()
  emptied.files['src/b.ts'].lines = { covered: 0, total: 0 }
  assert.deepEqual(ratchet(floor(), emptied, SOURCES), [])
  assert.deepEqual(check(emptied, measuredAtFloor(), SOURCES), ['src/b.ts lines: 30/40 (75.00%) is below the floor 0/0 (100.00%)'])
})

const MALFORMED_COUNTS = {
  'an empty entry': {},
  'null counts': { covered: null, total: null },
  'a missing count': { covered: 90 },
  'sign-flipped counts': { covered: -90, total: -100 },
  'a negative count': { covered: 0, total: -1 },
  'negative counts with covered below total': { covered: -100, total: -90 },
  'equal negative counts': { covered: -1, total: -1 },
  'covered above total': { covered: 101, total: 100 },
  'a fraction': { covered: 90.5, total: 100 },
  'string counts': { covered: '90', total: '100' },
  'counts past the safe integers': { covered: 1e308, total: 1e308 },
  'an extra key': { covered: 90, total: 100, spare: 1 },
  'a bare number': 90,
}

const COMMITTED = 'coverage-floor.json'

test('a floor entry that is not non-negative integer counts with covered <= total is refused by check, raise and ratchet', () => {
  for (const [name, entry] of Object.entries(MALFORMED_COUNTS)) {
    const overall = floor()
    overall.overall.lines = entry
    const perFile = floor()
    perFile.files['src/b.ts'].functions = entry
    const want = (where, label = COMMITTED) => new RegExp(`^${label.replaceAll('.', '\\.')} ${where}: expected \\{ covered, total \\} as non-negative integers with covered <= total, got `)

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

test('a floor with every entry emptied cannot hold a drop, so a measurement below the old floor is no longer excused', () => {
  const emptied = floor()
  for (const metric of ['lines', 'branches', 'functions']) {
    emptied.overall[metric] = {}
    emptied.files['src/b.ts'][metric] = {}
  }
  const dropped = measuredAtFloor()
  dropped.files['src/b.ts'].lines = { covered: 20, total: 40 }
  dropped.overall.lines = { covered: 80, total: 100 }
  const failures = check(emptied, dropped, SOURCES)
  assert.equal(failures.length, 6)
  assert.ok(failures.every(failure => /^coverage-floor\.json (overall|src\/b\.ts) (lines|branches|functions): expected /.test(failure)), failures.join('\n'))
  assert.equal(ratchet(floor(), emptied, SOURCES).length, 6)
})

test('a floor missing a metric, an entry, or its lists, or with an unknown metric, is refused and named', () => {
  const noMetric = floor()
  delete noMetric.files['src/a.ts'].branches
  assert.deepEqual(check(noMetric, measuredAtFloor(), SOURCES), [
    'coverage-floor.json src/a.ts: expected exactly lines, branches, functions, got {"lines":{"covered":60,"total":60},"functions":{"covered":6,"total":6}}',
  ])
  const extraMetric = floor()
  extraMetric.overall.statements = { covered: 1, total: 1 }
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

test('the ratchet command refuses a lowered floor and accepts the committed one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-ratchet-'))
  try {
    cpSync(join(ROOT, 'scripts'), join(dir, 'scripts'), { recursive: true })
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'a.ts'), '')
    const committed = floor()
    committed.unmeasured = []
    delete committed.files['src/b.ts']
    committed.overall = structuredClone(committed.files['src/a.ts'])
    writeFileSync(join(dir, 'coverage-floor.json'), formatFloor(committed))
    const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' })
    git('init', '--quiet')
    git('add', 'coverage-floor.json')
    git('commit', '--quiet', '-m', 'floor')
    const ratchetAt = rev => spawnSync(process.execPath, ['scripts/coverage.mjs', '--ratchet', rev], { cwd: dir, encoding: 'utf8' })

    const same = ratchetAt('HEAD')
    assert.equal(same.status, 0, same.stderr)

    const lowered = committed
    lowered.files['src/a.ts'].branches = { covered: 29, total: 30 }
    writeFileSync(join(dir, 'coverage-floor.json'), formatFloor(lowered))
    const refused = ratchetAt('HEAD')
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /src\/a\.ts branches: 29\/30 \(96\.67%\) dropped below the base floor 30\/30 \(100\.00%\)/)

    const emptiedText = formatFloor(lowered).replace(/"lines": \{ "covered": 60, "total": 60 \}/g, '"lines": {}')
    assert.match(emptiedText, /"lines": \{\}/)
    writeFileSync(join(dir, 'coverage-floor.json'), emptiedText)
    const malformed = ratchetAt('HEAD')
    assert.equal(malformed.status, 1)
    assert.match(malformed.stderr, /coverage: coverage-floor\.json overall lines: expected \{ covered, total \} as non-negative integers with covered <= total, got \{\}/)

    const unknown = ratchetAt('no-such-rev')
    assert.equal(unknown.status, 1)
    assert.match(unknown.stderr, /no-such-rev is not a commit/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)
