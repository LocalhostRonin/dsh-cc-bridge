/**
 * The lifecycle fault matrix of the live compatibility test. Each row runs the whole harness (`main`, in its own process,
 * over a fake dsh) and interrupts or faults it at one chosen point; one helper then holds every row to the same
 * post-conditions, which do not depend on which wait the signal happened to land in, so no row is timing-sensitive:
 *
 * - P1 the exit code is the signal's (130 INT, 143 TERM, 129 HUP), 0 for a run that ends by itself, 1 for a run that fails
 * - P2 no run directory and no lock is left under the temp directory, and no process that names it
 * - P3 no process is left in dsh's process group
 * - P4 a signalled run wrote no report; a run that ended by itself wrote one
 * - P5 teardown reported nothing ("cleanup failed")
 * - P6 a run that loops tool rounds made at most the request cap, and a cancel ended the loop
 * - P7 what a stale run directory names but the harness did not prove is its own is still there; what it proved is gone
 * - P8 a process table that is faulty changes none of the above, and the group is in the owner file before it is first read
 *
 * A row varies one axis from its baseline (the signal, where it lands, what dsh does wrong, what `ps` does, what a dead run
 * left behind); a row that needs two says why. The file counts its rows: a row that is skipped without a reason, or filtered
 * out, fails it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REQUEST_CAP } from '../scripts/live-compat/scenario.ts'
import { RUN_PREFIX, encodeCwd, liveProcesses } from '../scripts/live-compat/sandbox.ts'
import { runMain, withTemp } from './support/run-harness.mjs'

const ROW_COUNT = 47
const CONCURRENCY = 4
const ROW_LIMIT_MS = 60_000
const MATRIX_LIMIT_MS = 240_000
const PACE_MS = 120
const EXIT_LIMIT_MS = 300
const SECOND_SIGNAL_MS = 15
const RUN_LIMIT_MS = 40_000
const RUN_BOUND_MS = 12_000
const HUNG_PS_S = 20
const REPORT = '0.2.2-rc.5.json'
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }

/** A signal the harness may not live to answer, so that only the next run can clean up after it. */
const UNANSWERED = ['twice', 'SIGKILL']

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Settles as `promise` does, or rejects after `ms`: a run that hangs fails its row, where the row's own timeout would leave it running. */
const within = (promise, ms, what) => {
  let timer
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not end within ${ms} ms`)), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/** Polls `test` every few milliseconds until it holds or the deadline passes. */
const until = async (test, what, limitMs = 15_000) => {
  const deadline = Date.now() + limitMs
  while (!test()) {
    assert.ok(Date.now() < deadline, `deadline passed waiting for ${what}`)
    await pause(2)
  }
}

const AXES = ['signal', 'trigger', 'flaw', 'ps', 'setup']

/** SIGINT a little into the run, dsh and `ps` healthy, nothing left by a dead run. */
const INTERRUPTED = { signal: 'SIGINT', trigger: { after: 'ready', ms: 100 }, flaw: undefined, ps: 'healthy', setup: undefined }

/** No signal at all: the run ends by itself. */
const UNDISTURBED = { ...INTERRUPTED, signal: undefined }

const row = (baseline, name, patch = {}, also = undefined) => ({ ...baseline, ...patch, name, varies: Object.keys(patch), also })

/** What a dead run leaves, written the way a harness writes it. Every setup puts what must outlive the run in `ctx`. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid

const staleRun = (ctx, { groups = [], works = [] } = {}) => {
  const path = join(ctx.temp, `${RUN_PREFIX}STALE`)
  mkdirSync(join(path, 'v1', 'work'), { recursive: true })
  writeFileSync(join(path, 'owner.json'), JSON.stringify({ pid: deadPid(), groups, works }))
  return { path, root: join(path, 'v1'), work: join(path, 'v1', 'work') }
}

/** A process group of the test's own, which a stale run's owner file may name. */
const startGroup = (ctx, script, name) => {
  const child = spawn('/bin/sh', ['-c', script, name], { detached: true, stdio: 'ignore' })
  child.unref()
  ctx.started.push(child.pid)
  return child
}

const groupAlive = pgid => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

const exists = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const startOf = pid => liveProcesses().find(candidate => candidate.pid === pid).start

const bystanderRow = (name, refusal, claimOf, { script = 'sleep 60', leaderLeaves = false } = {}) => row(UNDISTURBED, name, {
  setup: async ctx => {
    const stale = staleRun(ctx)
    const child = startGroup(ctx, script, 'a-bystander')
    if (leaderLeaves) await until(() => !exists(child.pid), 'the leader to be gone')
    ctx.refusal = refusal
    ctx.alive.push(child.pid)
    writeFileSync(join(stale.path, 'owner.json'), JSON.stringify({ pid: deadPid(), groups: claimOf(child.pid, stale), works: [] }))
  },
})

const victimAt = (ctx, work) => {
  const dir = join(ctx.projects, encodeCwd(work))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'precious'), 'x')
  ctx.keep.push(join(dir, 'precious'))
}

/** A work path the sweep must not honour, with transcript directories at the exact encoding of it. */
const hostileRow = (name, workOf, { lookAlike = false } = {}) => row(UNDISTURBED, name, {
  setup: ctx => {
    const stale = staleRun(ctx)
    const work = workOf(stale)
    writeFileSync(join(stale.path, 'owner.json'), JSON.stringify({ pid: deadPid(), groups: [], works: [work] }))
    victimAt(ctx, work)
    if (lookAlike) victimAt(ctx, join('/other', `${RUN_PREFIX}STALE`, 'v1', 'work'))
  },
})

const NEVER_STARTED = 'Mon Jan  1 00:00:00 2001'

const ROWS = [
  row(INTERRUPTED, 'SIGINT 100 ms into the run (the baseline)'),
  row(INTERRUPTED, 'SIGTERM', { signal: 'SIGTERM' }),
  row(INTERRUPTED, 'SIGHUP', { signal: 'SIGHUP' }),
  row(INTERRUPTED, 'a second SIGINT 15 ms after the first', { signal: 'twice' }),
  row(INTERRUPTED, 'SIGKILL, with a dsh that ignores the end of its input, which only the next run can end', { signal: 'SIGKILL', flaw: 'ignore-eof' }, 'the harness cannot clean up, and a dsh that leaves on its own would not need the next run'),
  row(INTERRUPTED, 'SIGKILL as the first read of the process table starts, with a dsh that ignores the end of its input: the next run leaves the group alone and says so', { signal: 'SIGKILL', flaw: 'ignore-eof', trigger: { after: 'ps', ms: 0 } }, 'a group with no start time is unproven, and only a dsh that does not leave on its own is still there to be left alone'),
  ...[0, 10, 25, 50, 200, 400, 800].map(ms => row(INTERRUPTED, `SIGINT ${ms} ms after dsh is ready`, { trigger: { after: 'ready', ms } })),
  row(INTERRUPTED, 'SIGINT as the first read of the process table starts', { trigger: { after: 'ps', ms: 0 } }),
  row(INTERRUPTED, 'SIGINT while the harness waits for a dsh that ignores the end of its input', { flaw: 'ignore-eof', trigger: { after: 'eof', ms: 0 } }, 'the wait only exists for a dsh that does not leave on its own'),
  row(INTERRUPTED, 'SIGINT during a run with a dsh that ignores the end of its input', { flaw: 'ignore-eof' }),
  row(INTERRUPTED, 'SIGINT during a run with a dsh that leaves a child behind', { flaw: 'leaves-child' }),
  row(INTERRUPTED, 'SIGINT while dsh keeps writing into its home directory', { flaw: 'writes-home' }),
  row(INTERRUPTED, 'SIGTERM while a tool step loops', { signal: 'SIGTERM', flaw: 'loop-tools', trigger: { after: 'ready', ms: 900 } }, 'the loop only starts at the fourth step'),
  ...['fail-once', 'fail-always', 'slow-once', 'hung-once'].map(ps => row(INTERRUPTED, `SIGINT as the first read of the process table starts, which is ${ps}`, { ps, trigger: { after: 'ps', ms: 0 } }, 'the owner file is read as the first read starts')),
  ...['fail-once', 'fail-always'].map(ps => row(INTERRUPTED, `SIGINT as the first read of the process table starts, which is ${ps}, with a dsh that ignores the end of its input`, { ps, flaw: 'ignore-eof', trigger: { after: 'ps', ms: 0 } }, 'a dsh that leaves on its own hides a group the harness has lost')),

  row(UNDISTURBED, 'no signal: the run ends by itself'),
  row(UNDISTURBED, 'no signal, a dsh that ignores the end of its input', { flaw: 'ignore-eof' }),
  row(UNDISTURBED, 'no signal, a dsh that leaves a child behind', { flaw: 'leaves-child' }),
  row(UNDISTURBED, 'no signal, a tool step that never stops asking for tool rounds', { flaw: 'loop-tools' }),
  row(UNDISTURBED, 'no signal, the first read of the process table never answers', { ps: 'hung-once' }),
  row(UNDISTURBED, 'no signal, the first read of the process table fails', { ps: 'fail-once' }),
  row(UNDISTURBED, 'no signal, every read of the process table fails', { ps: 'fail-always' }),

  bystanderRow('a dead run names a group the harness cannot prove its own: its leader started when the file says but is not the run\'s', /left alone: the leader's command line does not name/, (pid, stale) => [{ pgid: pid, start: startOf(pid), root: stale.root }]),
  bystanderRow('a dead run names a group whose leader started at another time: the id was reused', /the group id was reused/, (pid, stale) => [{ pgid: pid, start: NEVER_STARTED, root: stale.root }]),
  bystanderRow('a dead run names a live group with no start time', /no start time was recorded/, (pid, stale) => [{ pgid: pid, root: stale.root }]),
  bystanderRow('a dead run names a group by a bare number', /a group entry that is not a claim of this run/, pid => [pid]),
  bystanderRow('a dead run names a group under a root outside its own directory', /a group entry that is not a claim of this run/, pid => [{ pgid: pid, start: startOf(pid), root: '/elsewhere/v1' }]),
  bystanderRow('a dead run names a group whose leader is gone and whose members are strangers', /neither runs from nor works in/, (pid, stale) => [{ pgid: pid, root: stale.root }], { script: 'sleep 60 & exit 0', leaderLeaves: true }),
  row(UNDISTURBED, 'a dead run names a group that is proven its own: it is ended', {
    setup: ctx => {
      const stale = staleRun(ctx)
      const child = startGroup(ctx, 'sleep 60 & wait', join(stale.root, 'leader'))
      ctx.gone.push(child.pid)
      writeFileSync(join(stale.path, 'owner.json'), JSON.stringify({ pid: deadPid(), groups: [{ pgid: child.pid, start: startOf(child.pid), root: stale.root }], works: [] }))
    },
  }),

  hostileRow('a dead run names a working directory with a trailing separator', stale => `${stale.work}/`),
  hostileRow('a dead run names a working directory with a parent step in it', stale => `${stale.root}/../v1/work`),
  hostileRow('a dead run names a working directory with a current-directory step in it', stale => `${stale.path}/./v1/work`),
  hostileRow('a dead run names a directory below a working directory', stale => join(stale.work, 'sub')),
  hostileRow('a dead run names a working directory that ends in a parent step', stale => `${stale.work}/..`),
  hostileRow('a dead run names a working directory that has the right tail under a parent that is not the temp directory', () => join('/elsewhere', `${RUN_PREFIX}STALE`, 'v1', 'work'), { lookAlike: true }),
  row(UNDISTURBED, 'a dead run names its own working directory but the transcript entry is a link', {
    setup: ctx => {
      const stale = staleRun(ctx)
      const victim = join(ctx.dir, 'elsewhere')
      mkdirSync(victim)
      writeFileSync(join(victim, 'precious'), 'x')
      mkdirSync(ctx.projects, { recursive: true })
      symlinkSync(victim, join(ctx.projects, encodeCwd(stale.work)))
      writeFileSync(join(stale.path, 'owner.json'), JSON.stringify({ pid: deadPid(), groups: [], works: [stale.work] }))
      ctx.keep.push(join(victim, 'precious'))
    },
  }),
  row(UNDISTURBED, 'a dead run names its own working directory: its transcripts are removed and a look-alike is not', {
    setup: ctx => {
      const stale = staleRun(ctx)
      const own = join(ctx.projects, encodeCwd(stale.work))
      mkdirSync(own, { recursive: true })
      writeFileSync(join(own, 'transcript'), 'x')
      ctx.removed.push(own)
      victimAt(ctx, join('/other', `${RUN_PREFIX}STALE`, 'v1', 'work'))
      writeFileSync(join(stale.path, 'owner.json'), JSON.stringify({ pid: deadPid(), groups: [], works: [stale.work] }))
    },
  }),
]

/** Throws for a matrix that is not what it says: rows that vary more than one axis without a reason, a skip without one, a repeated name. */
const validateRows = rows => {
  const names = new Set()
  for (const { name, varies, also, skip } of rows) {
    assert.ok(!names.has(name), `two rows are named ${name}`)
    names.add(name)
    assert.ok(varies.every(axis => AXES.includes(axis)), `${name} varies something that is no axis`)
    assert.ok(varies.length <= 1 || (typeof also === 'string' && also !== ''), `${name} varies ${varies.join(' and ')} and does not say why`)
    assert.ok(skip === undefined || (typeof skip === 'string' && skip !== ''), `${name} is skipped without a reason`)
  }
}

/**
 * A `ps` first on the harness's PATH that notes its first call and then behaves as `mode` says, and is the real one otherwise.
 * With `hold`, the first call also waits for the test to say `release`, so the test can read the owner file and signal the
 * harness while that read is in flight and not before or after it.
 */
const psShim = (dir, mode, hold) => {
  const bin = join(dir, 'ps-bin')
  const state = join(dir, 'ps-state')
  mkdirSync(bin)
  mkdirSync(state)
  const real = spawnSync('/bin/sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim()
  const once = (name, action) => `if [ ! -e "${state}/${name}" ]; then : > "${state}/${name}"; ${action}; fi`
  const behaviour = {
    healthy: ':',
    'fail-always': 'echo "ps: injected failure" >&2; exit 1',
    'fail-once': once('failed', 'echo "ps: injected failure" >&2; exit 1'),
    'slow-once': once('slowed', 'sleep 1.5'),
    'hung-once': once('hung', `exec sleep ${HUNG_PS_S}`),
  }[mode]
  const waiting = hold ? `if [ ! -e "${state}/held" ]; then : > "${state}/held"; while [ ! -e "${state}/release" ]; do sleep 0.01; done; fi` : ':'
  writeFileSync(join(bin, 'ps'), `#!/bin/sh\n: > "${state}/called"\n${waiting}\n${behaviour}\nexec "${real}" "$@"\n`)
  chmodSync(join(bin, 'ps'), 0o755)
  return { path: `${bin}:${process.env.PATH}`, called: join(state, 'called'), release: () => writeFileSync(join(state, 'release'), '') }
}

const ownDir = run => readdirSync(run.temp).find(entry => entry.startsWith(RUN_PREFIX) && entry !== `${RUN_PREFIX}STALE`)

/** What the run's owner file says now, or undefined while it is not readable (it is being written, or not there yet). */
const ownerOf = run => {
  const name = ownDir(run)
  try {
    return name === undefined ? undefined : JSON.parse(readFileSync(join(run.temp, name, 'owner.json'), 'utf8'))
  } catch {
    return undefined
  }
}

const isGroupId = value => Number.isInteger(value) && value > 1

/** The id of dsh's group, from what dsh wrote (`ready`, which may be read half written) or the owner file, whichever is there first. Never an id that could name more than dsh's group: 0 is the caller's own. */
const learnGroup = (run, ctx) => {
  const name = ownDir(run)
  if (name === undefined || ctx.pgid !== undefined) return
  let found
  try {
    found = Number(readFileSync(join(run.temp, name, 'v1', 'work', 'ready'), 'utf8'))
  } catch {
    found = ownerOf(run)?.groups[0]?.pgid
  }
  if (isGroupId(found)) ctx.pgid = found
}

const markerExists = (run, what) => {
  const name = ownDir(run)
  return name !== undefined && existsSync(join(run.temp, name, 'v1', 'work', what))
}

const killGroups = pgids => {
  for (const pgid of pgids.filter(isGroupId)) {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

const expectedCode = rowSpec => {
  if (rowSpec.signal !== undefined) return SIGNAL_EXIT[rowSpec.signal]
  if (rowSpec.ps === 'fail-always') return 3
  return rowSpec.flaw === 'loop-tools' ? 1 : 0
}

/** The post-conditions every row is held to. */
const holds = async (spec, ctx, run, result) => {
  const label = message => `${message}\n${run.output.err}`
  const byDefault = UNANSWERED.includes(spec.signal) && result.code === null
  // P1
  if (spec.signal === 'SIGKILL') assert.equal(result.signal, 'SIGKILL', label('P1: the harness was not killed'))
  else if (spec.signal === 'twice') assert.ok(result.code === SIGNAL_EXIT.SIGINT || byDefault && result.signal === 'SIGINT', label(`P1: exit ${result.code} signal ${result.signal}`))
  else assert.equal(result.code, expectedCode(spec), label('P1: exit code'))
  // P5
  assert.doesNotMatch(run.output.err, /cleanup failed/, 'P5: teardown reported a failure')
  if (!byDefault) {
    // P2
    assert.deepEqual(run.leftovers(), { entries: [], processes: [] }, 'P2: the run left a directory, a lock or a process')
    // P4
    if (spec.signal === undefined) assert.ok(existsSync(join(ctx.dir, 'results', REPORT)), 'P4: the run that ended by itself wrote no report')
    else assert.equal(existsSync(join(ctx.dir, 'results')), false, 'P4: a signalled run wrote a report')
  }
  // P3
  if (ctx.pgid !== undefined && !byDefault) await until(() => !groupAlive(ctx.pgid), `P3: dsh's group ${ctx.pgid} to be gone`, 5_000)
  // P6
  if (spec.signal === undefined && spec.flaw === 'loop-tools') {
    const report = JSON.parse(readFileSync(join(ctx.dir, 'results', REPORT), 'utf8'))
    assert.ok(report.attempts <= REQUEST_CAP, `P6: ${report.attempts} requests were made, the cap is ${REQUEST_CAP}`)
    assert.ok(report.steps.some(step => step.stopReason === 'cancelled'), 'P6: no cancel ended the loop')
  }
  // P7
  for (const pgid of ctx.alive) assert.ok(groupAlive(pgid), `P7: group ${pgid}, which the harness could not prove its own, was ended`)
  for (const pgid of ctx.gone) await until(() => !groupAlive(pgid), `P7: group ${pgid}, which the harness proved the dead run's, to be ended`, 5_000)
  for (const path of ctx.keep) assert.ok(existsSync(path), `P7: ${path} was removed`)
  for (const path of ctx.removed) assert.equal(existsSync(path), false, `P7: ${path} was not removed`)
  if (ctx.refusal !== undefined) assert.match(run.output.err, ctx.refusal, 'P7: the refusal was not printed')
  // P8
  if (spec.signal !== undefined && spec.trigger.after === 'ps') {
    assert.deepEqual(Object.keys(ctx.ownerAtPs ?? {}).toSorted(), ['pgid', 'root'], 'P8: the group was not in the owner file, without a start time, as the first read of the process table began')
  }
  if (spec.signal === undefined && spec.setup === undefined && ctx.pgid !== undefined) {
    assert.ok(ctx.ownerMidRun?.some(entry => entry.pgid === ctx.pgid && typeof entry.root === 'string'), 'P8: the group was not in the owner file while the run was in flight')
  }
  if (spec.ps === 'hung-once' && spec.signal === undefined) {
    const report = JSON.parse(readFileSync(join(ctx.dir, 'results', REPORT), 'utf8'))
    assert.equal(report.notes.filter(note => /owner file has no start time for dsh's group/.test(note)).length, 1, 'P8: the report does not say the start time is missing')
  }
}

const runRow = spec => withTemp(async dir => {
  const ctx = { dir, temp: join(dir, 'tmp'), projects: join(dir, 'claude', 'projects'), started: [], alive: [], gone: [], keep: [], removed: [], pgid: undefined, ownerAtPs: undefined, ownerMidRun: undefined, refusal: undefined }
  mkdirSync(ctx.temp, { recursive: true })
  const ps = psShim(dir, spec.ps, spec.trigger.after === 'ps')
  await spec.setup?.(ctx)
  const flaw = spec.flaw === 'writes-home' ? { FAKE_DSH_WRITES_INTO_HOME: '1' } : spec.flaw === undefined ? {} : { FAKE_DSH_FLAW: spec.flaw }
  const env = { PATH: ps.path, FAKE_DSH_PACE_MS: String(PACE_MS), HARNESS_EXIT_LIMIT_MS: String(EXIT_LIMIT_MS), ...flaw }
  const run = runMain(dir, env)
  try {
    const began = Date.now()
    let over = false
    void run.closed.then(() => { over = true })
    if (spec.signal === undefined) {
      await until(() => {
        learnGroup(run, ctx)
        return over || ctx.pgid !== undefined
      }, 'dsh to be up')
      ctx.ownerMidRun = ownerOf(run)?.groups
    } else {
      const { after, ms } = spec.trigger
      await until(() => over || (after === 'ps' ? existsSync(ps.called) : markerExists(run, after)), `the run to reach ${after}`)
      learnGroup(run, ctx)
      if (after === 'ps') ctx.ownerAtPs = ownerOf(run)?.groups[0]
      await pause(ms)
      // SIGKILL ends the harness where it stands, so the row lets the owner file be complete first, unless it is the first read of the table that is under test
      if (spec.signal === 'SIGKILL' && after !== 'ps') await until(() => over || ownerOf(run)?.groups.some(group => group.start !== undefined), 'the start time to be in the owner file')
      assert.equal(run.child.kill(spec.signal === 'twice' ? 'SIGINT' : spec.signal), true, 'the run was over before the signal reached it')
      if (spec.signal === 'twice') {
        await pause(SECOND_SIGNAL_MS)
        run.child.kill('SIGINT')
      }
      if (after === 'ps') ps.release()
    }
    const result = await within(run.closed, RUN_LIMIT_MS, 'the run')
    assert.ok(Date.now() - began < RUN_BOUND_MS, `the run took longer than ${RUN_BOUND_MS} ms: a deadline that should be short (dsh leaving, a process table read) was not`)
    await holds(spec, ctx, run, result)
    if (UNANSWERED.includes(spec.signal)) {
      const next = runMain(dir, { PATH: ps.path })
      const { code } = await within(next.closed, RUN_LIMIT_MS, 'the run after the unanswered signal')
      assert.equal(code, 0, `the run after the unanswered signal did not pass: ${next.output.err}`)
      if (spec.trigger.after === 'ps') {
        assert.match(next.output.err, /group \d+ left alone: no start time was recorded/, 'the run after the unanswered signal did not say it left the group alone')
        assert.deepEqual(next.leftovers().entries, [], 'the run after the unanswered signal left a directory or a lock')
        assert.ok(groupAlive(ctx.pgid), 'the run after the unanswered signal ended a group it could not prove its own')
      } else {
        assert.deepEqual(next.leftovers(), { entries: [], processes: [] }, 'the run after the unanswered signal left something')
        if (ctx.pgid !== undefined) await until(() => !groupAlive(ctx.pgid), 'the group of the run that was not let clean up to be gone', 5_000)
      }
    }
  } finally {
    run.child.kill('SIGKILL')
    const table = liveProcesses()
    const own = table.find(member => member.pid === process.pid).pgid
    killGroups([ctx.pgid, ...ctx.started, ...table.filter(member => member.command.includes(ctx.temp)).map(member => member.pgid)].filter(pgid => pgid !== undefined && pgid !== own))
  }
})

test('the matrix declares the rows it runs, each varying one axis or saying why not', { timeout: 10_000 }, () => {
  assert.equal(ROWS.length, ROW_COUNT)
  validateRows(ROWS)
  assert.throws(() => validateRows([row(INTERRUPTED, 'a', { signal: 'SIGTERM', flaw: 'ignore-eof' })]), /varies signal and flaw and does not say why/)
  assert.throws(() => validateRows([row(INTERRUPTED, 'a', {}), row(INTERRUPTED, 'a', {})]), /two rows are named a/)
  assert.throws(() => validateRows([{ ...row(INTERRUPTED, 'a'), skip: '' }]), /a is skipped without a reason/)
  assert.throws(() => validateRows([row(INTERRUPTED, 'a', { speed: 'fast' })]), /a varies something that is no axis/)
})

test('the lifecycle matrix', { concurrency: CONCURRENCY, timeout: MATRIX_LIMIT_MS }, async context => {
  const ran = []
  const skipped = ROWS.filter(spec => spec.skip !== undefined)
  await Promise.all(ROWS.filter(spec => spec.skip === undefined).map(spec => context.test(spec.name, { timeout: ROW_LIMIT_MS }, async () => {
    ran.push(spec.name)
    await runRow(spec)
  })))
  assert.equal(ran.length + skipped.length, ROWS.length, 'a row was filtered out')
})
