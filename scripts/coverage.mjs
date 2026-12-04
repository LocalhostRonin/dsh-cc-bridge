/**
 * Coverage of src/ against the committed floor.
 *
 *   node scripts/coverage.mjs                  run the tests, fail if more is uncovered than coverage-floor.json allows
 *   node scripts/coverage.mjs --raise          run the tests, then lower coverage-floor.json's uncovered counts to what they measured
 *   node scripts/coverage.mjs --ratchet <rev>  fail if coverage-floor.json allows more uncovered than it did at <rev>
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  SOURCE_GLOB, SOURCE_PATTERN, TEST_FILES, TEST_FLAGS, check, formatFloor, parseLcov, raise, ratchet,
} from './coverage-floor.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const FLOOR_FILE = 'coverage-floor.json'

const fail = failures => {
  for (const failure of failures) console.error(`coverage: ${failure}`)
  process.exit(1)
}

const sourceFiles = () => readdirSync(join(ROOT, 'src'), { recursive: true })
  .filter(path => SOURCE_PATTERN.test(path))
  .map(path => `src/${path.replaceAll('\\', '/')}`)
  .sort()

// fail() exits the process, which skips a finally; so the failure is reported only after the directory is gone.
const measure = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-coverage-'))
  let outcome
  try {
    const lcov = join(dir, 'coverage.lcov')
    const run = spawnSync(process.execPath, [
      ...TEST_FLAGS,
      '--experimental-test-coverage',
      `--test-coverage-include=${SOURCE_GLOB}`,
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=lcov', `--test-reporter-destination=${lcov}`,
      '--test', TEST_FILES,
    ], { cwd: ROOT, stdio: 'inherit' })
    outcome = run.status === 0
      ? { measured: parseLcov(readFileSync(lcov, 'utf8')) }
      : { failure: `the tests did not pass (${run.status === null ? `signal ${run.signal}` : `exit ${run.status}`})` }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  if (outcome.failure !== undefined) fail([outcome.failure])
  return outcome.measured
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

const [mode, rev] = process.argv.slice(2)
const floorPath = join(ROOT, FLOOR_FILE)

if (mode === undefined) {
  const failures = check(JSON.parse(readFileSync(floorPath, 'utf8')), measure(), sourceFiles())
  if (failures.length > 0) fail(failures)
  console.log('coverage: no more uncovered than the floor allows')
} else if (mode === '--raise') {
  const outcome = raise(JSON.parse(readFileSync(floorPath, 'utf8')), measure(), sourceFiles())
  if (outcome.failures.length > 0) fail(outcome.failures)
  writeFileSync(floorPath, formatFloor(outcome.floor))
  console.log(`coverage: wrote ${FLOOR_FILE}`)
} else if (mode === '--ratchet' && rev !== undefined) {
  try {
    git('rev-parse', '--verify', '--quiet', `${rev}^{commit}`)
  } catch {
    fail([`${rev} is not a commit in this repository`])
  }
  if (git('ls-tree', '--name-only', rev, FLOOR_FILE).trim() === '') {
    console.log(`coverage: ${rev} has no ${FLOOR_FILE}; nothing to hold the floor against`)
  } else {
    const failures = ratchet(JSON.parse(git('show', `${rev}:${FLOOR_FILE}`)), JSON.parse(readFileSync(floorPath, 'utf8')), sourceFiles())
    if (failures.length > 0) fail(failures)
    console.log(`coverage: ${FLOOR_FILE} allows no more uncovered than at ${rev}`)
  }
} else {
  console.error('usage: node scripts/coverage.mjs [--raise | --ratchet <rev>]')
  process.exit(2)
}
