/**
 * The live smoke stays opt-in: it refuses without BRIDGE_LIVE_SMOKE=1 before importing anything that could reach
 * the account, and no npm script or CI step runs it. None of these tests ever sets the variable to 1.
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const TEST_TIMEOUT_MS = 10_000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'live-smoke.mjs')
const REFUSED = 2

const OPT_IN_HINT = /BRIDGE_LIVE_SMOKE=1 npm run smoke:live/
const SPAWN_TIMEOUT_MS = 3_000

// Spawned without --experimental-test-module-mocks and with a scrubbed env: if the env guard ever broke, the
// script's second refusal still stops it before run() can import the SDK. Credential and config variables never reach
// the child; only PATH does, plus a non-1 BRIDGE_LIVE_SMOKE when a test supplies it.
const runWith = value => {
  const env = { PATH: process.env.PATH }
  if (value !== undefined) env.BRIDGE_LIVE_SMOKE = value
  return spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, env, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS })
}

test('it refuses with exit 2 and says how to opt in when BRIDGE_LIVE_SMOKE is unset', () => {
  const run = runWith(undefined)
  assert.equal(run.status, REFUSED)
  assert.equal(run.stdout, '')
  assert.match(run.stderr, /live smoke refused/)
  assert.match(run.stderr, OPT_IN_HINT)
})

test('only the exact value 1 opts in', () => {
  for (const value of ['', '0', 'true', 'yes', '11', ' 1']) {
    const run = runWith(value)
    assert.equal(run.status, REFUSED, JSON.stringify(value))
    assert.equal(run.stdout, '', JSON.stringify(value))
    assert.match(run.stderr, OPT_IN_HINT, JSON.stringify(value))
  }
})

test('the script imports nothing but node: modules until the guard has run', () => {
  const source = readFileSync(SCRIPT, 'utf8')
  const staticImports = [...source.matchAll(/^import .* from '([^']+)'$/gm)].map(match => match[1])
  assert.ok(staticImports.length > 0)
  assert.deepEqual(staticImports.filter(specifier => !specifier.startsWith('node:')), [])
  const guard = source.indexOf('const refusal = refusalReason()')
  assert.ok(guard > 0)
  for (const dynamic of source.matchAll(/\bimport\('([^']+)'\)/g)) {
    const inRun = source.lastIndexOf('const run = async', dynamic.index)
    assert.ok(inRun > 0 && inRun < dynamic.index && dynamic.index < guard, dynamic[1])
  }
})

test('no other npm script and no CI step runs the live smoke', () => {
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(scripts['smoke:live'], 'node --experimental-test-module-mocks scripts/live-smoke.mjs')
  for (const [name, command] of Object.entries(scripts)) {
    if (name !== 'smoke:live') assert.doesNotMatch(command, /smoke/, name)
  }
  const workflows = join(ROOT, '.github', 'workflows')
  for (const file of readdirSync(workflows)) {
    assert.doesNotMatch(readFileSync(join(workflows, file), 'utf8'), /smoke|BRIDGE_LIVE/i, file)
  }
})
