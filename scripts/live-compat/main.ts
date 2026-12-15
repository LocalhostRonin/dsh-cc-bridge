/**
 * The live compatibility test: for each dsh version, install dsh in a sandbox, add the bridge from `npm pack` of this
 * tree, drive one long-running dsh over ACP through the scenario, and judge the trace against the continuity rule.
 *
 *   BRIDGE_LIVE_COMPAT=1 npm run test:live-compat -- [--versions a,b] [--results-dir DIR] [--driver-check] [--write-record] [--keep-transcripts]
 *
 * Exit codes: 0 every check passed, 1 a check failed or the run broke, 3 nothing failed but a check was inconclusive, 2 refused (entry script),
 * 130, 143 and 129 interrupted by SIGINT, SIGTERM or SIGHUP after the teardown.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { DECISION_PREFIX } from './events.ts'
import type { ParseError } from './events.ts'
import { expectedPerStep, servingSession, evaluate, verdictsOf } from './invariants.ts'
import type { Trace } from './invariants.ts'
import { renderMarkdown, renderSummary, statusOf, toRecordResult, updateRecordFile } from './record.ts'
import type { VersionRun } from './record.ts'
import { play, readEvidence, sliceOf } from './run.ts'
import { MODEL, PROVIDER, REQUEST_CAP, buildScenario, plannedRequests } from './scenario.ts'
import {
  RESERVED_PORT, acquireLock, addBridge, assertIsolated, createRunDir, createSandbox, createTeardown, descendantsOf, factsOf, installDsh,
  listeningPorts, packBridge, processTable, projectsDir, removeOwnTranscripts, sweepStale, workPathOf,
} from './sandbox.ts'
import type { RunDir, Sandbox, Teardown, Undo } from './sandbox.ts'
import { startDsh } from './acp.ts'
import type { DriverSeams } from './acp.ts'

const REPO = resolve(import.meta.dirname, '..', '..')
const RECORD_PATH = join(REPO, 'docs', 'live-compat.json')
export const DEFAULT_VERSIONS = ['0.2.1-rc.2', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.2']
const SEED_BYTES = 3
const NOTE_LIMIT = 240
const MS_PER_SECOND = 1000

interface Options {
  readonly versions: readonly string[]
  readonly resultsDir: string
  readonly driverCheck: boolean
  readonly writeRecord: boolean
  readonly keepTranscripts: boolean
}

const USAGE = 'usage: BRIDGE_LIVE_COMPAT=1 npm run test:live-compat -- [--versions a,b,c] [--results-dir DIR] [--driver-check] [--write-record] [--keep-transcripts]'

export const parseArgs = (args: readonly string[], env: NodeJS.ProcessEnv, now: Date): Options | string => {
  let versions = (env['BRIDGE_LIVE_COMPAT_VERSIONS'] ?? '').split(',').map(version => version.trim()).filter(version => version !== '')
  let resultsDir = join(tmpdir(), `dsh-bridge-live-compat-results-${now.toISOString().replaceAll(/[-:]/g, '').slice(0, 15)}`)
  const flags = { driverCheck: false, writeRecord: false, keepTranscripts: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--versions' || arg === '--results-dir') {
      const value = args.at(index + 1)
      if (value === undefined || value.startsWith('--')) return `${arg} needs a value\n${USAGE}`
      index += 1
      if (arg === '--versions') versions = value.split(',').map(version => version.trim()).filter(version => version !== '')
      else resultsDir = resolve(value)
    } else if (arg === '--driver-check') flags.driverCheck = true
    else if (arg === '--write-record') flags.writeRecord = true
    else if (arg === '--keep-transcripts') flags.keepTranscripts = true
    else return `unknown argument ${arg}\n${USAGE}`
  }
  if (flags.driverCheck && flags.writeRecord) return `--write-record needs a live run, not --driver-check\n${USAGE}`
  const chosen = versions.length === 0 ? DEFAULT_VERSIONS : versions
  const bad = chosen.find(version => !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version))
  return bad === undefined ? { versions: chosen, resultsDir, ...flags } : `${bad} is not a dsh version\n${USAGE}`
}

const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const

/** What main reaches outside the process through, so a test can stand in for the npm install of dsh. */
export interface Installer {
  installDsh(sandbox: Sandbox, version: string, signal: AbortSignal): Promise<void>
}

interface Context {
  readonly options: Options
  readonly runDir: RunDir
  readonly tarball: string | undefined
  readonly seed: string
  readonly teardown: Teardown
  /** Aborts when the run is interrupted, ending any install still in flight. */
  readonly interrupt: AbortSignal
  readonly installer: Installer
  readonly seams: Pick<DriverSeams, 'exitLimitMs' | 'psLimitMs'> & {
    /** A teardown step that runs after dsh and the sandbox are gone and before the run directory is removed, so a test can hold teardown half way. */
    readonly holdTeardown?: Undo
  }
}

interface Executed {
  readonly run: VersionRun
  readonly trace: Trace
  readonly seed: string
  readonly work: string
}

const executeVersion = async (context: Context, index: number, version: string): Promise<Executed> => {
  const { options, runDir, teardown } = context
  const live = !options.driverCheck
  const name = `v${index + 1}`
  const scenario = buildScenario(context.seed, workPathOf(runDir.path, name))
  const sandbox = createSandbox(runDir, name, scenario.files, live ? PROVIDER : 'livecompat-stub', live ? MODEL : 'stub-1', !live)
  const sandboxCleanup = (): void => {
    if (!options.keepTranscripts) removeOwnTranscripts(projectsDir(), sandbox.work)
    rmSync(sandbox.root, { recursive: true, force: true })
  }
  const withdrawSandbox = teardown.add(sandboxCleanup)
  assertIsolated(sandbox)
  console.log(`dsh ${version}: installing into the sandbox`)
  await context.installer.installDsh(sandbox, version, context.interrupt)
  if (live) await addBridge(sandbox, context.tarball as string, context.interrupt)
  const facts = factsOf(REPO, sandbox, version, live)

  const notes: string[] = []
  const written = { start: false }
  const dsh = startDsh(sandbox, teardown, claim => {
    runDir.addGroup(claim)
    written.start = claim.start !== undefined
  }, live, context.seams)
  if (!written.start) notes.push('the owner file has no start time for dsh\'s group (the process table could not say it), so a later sweep would leave that group alone')
  const stopped = { exitCode: null as number | null, stderr: '', left: undefined as number | undefined }
  let loaded: Trace['loaded']
  let played: Awaited<ReturnType<typeof play>> = { steps: [], stoppedBecause: undefined, budgetExceeded: undefined }
  console.log(`dsh ${version}: running ${plannedRequests(scenario)} planned requests`)
  try {
    await dsh.start()
    const session = await dsh.newSession(sandbox.work)
    loaded = { provider: session.provider, model: session.model, offered: session.offered }
    const ports = listeningPorts([dsh.pid, ...descendantsOf(processTable(), dsh.pid).map(row => row.pid)])
    if (ports?.includes(RESERVED_PORT) === true) throw new Error(`the driven dsh listens on ${RESERVED_PORT}, a port this run keeps clear of`)
    notes.push(ports === undefined ? 'listeners: lsof is not available, so listening ports were not checked' : `listening ports in dsh's process tree: ${ports.length === 0 ? 'none' : ports.join(', ')}`)
    played = await play(dsh, scenario, REQUEST_CAP)
  } catch (error) {
    played = { steps: played.steps, stoppedBecause: (error as Error).message, budgetExceeded: undefined }
  } finally {
    Object.assign(stopped, await dsh.stop())
  }
  const evidence = live ? readEvidence(projectsDir(), sandbox.work) : undefined
  sandboxCleanup()
  withdrawSandbox()

  const all = sliceOf(dsh.seen)
  const parseErrors: ParseError[] = [...all.parseErrors, ...(evidence?.errors ?? [])]
  if (evidence !== undefined && !evidence.found && played.steps.length > 0) {
    parseErrors.push({ source: 'transcript', why: 'no CLI transcript directory of this run was found, so the CLI session evidence is missing' })
  }
  const trace: Trace = {
    live, loaded, steps: played.steps, stoppedBecause: played.stoppedBecause, budgetExceeded: played.budgetExceeded, parseErrors, bridgeLogs: all.bridgeLogs,
    sessions: evidence?.found === true ? evidence.sessions : undefined,
  }
  const findings = evaluate(scenario, trace)
  const expected = expectedPerStep(trace.steps)
  const cancelled = trace.steps.find(step => step.holdersAtCancel !== undefined)
  if (cancelled !== undefined) notes.push(`CLI processes under dsh at the moment of the cancel: ${cancelled.holdersAtCancel}; commands in its process tree: ${cancelled.processesAtCancel?.join(', ') ?? 'not read'}`)
  if (stopped.exitCode !== 0) notes.push(`dsh exited with ${stopped.exitCode ?? 'a signal'}`)
  if (stopped.left !== undefined) notes.push(`dsh left ${stopped.left} ${stopped.left === 1 ? 'process' : 'processes'} in its group when it exited${stopped.left === 0 ? '' : ' (the harness ended them)'}`)
  if (stopped.stderr.trim() !== '') notes.push(`dsh stderr, last part: ${stopped.stderr.trim().slice(-NOTE_LIMIT)}`)
  notes.push(...all.otherLogs.map(line => `dsh log: ${line.replaceAll(/\s+/g, ' ').slice(0, NOTE_LIMIT)}`))
  const requests = new Set(evidence?.sessions.flatMap(session => [...session.requests.keys()]))
  const run: VersionRun = {
    mode: live ? 'live' : 'driver-check', facts, model: MODEL, date: new Date().toISOString().slice(0, 10),
    planned: plannedRequests(scenario), attempts: played.steps.reduce((sum, step) => sum + step.attempts, 0),
    transcriptRequests: evidence?.found === true ? requests.size : undefined,
    checks: verdictsOf(scenario, trace, findings), findings,
    steps: played.steps.map((step, position) => ({
      index: step.index, kind: scenario.steps[step.index - 1].kind, check: scenario.steps[step.index - 1].check,
      expected: expected[position], observed: step.decisions.map(decision => `${decision.mode}/${decision.reason}`),
      stopReason: step.stopReason, attempts: step.attempts,
      cliSession: trace.sessions === undefined ? undefined : servingSession(scenario, trace.sessions, step.index)?.id.slice(0, 8),
    })),
    decisionLines: dsh.seen.flatMap(item => (item.src === 'obs' && item.event.t === 'log' && item.event.text.startsWith(DECISION_PREFIX) ? [item.event.text] : [])),
    notes,
  }
  return { run, trace, seed: context.seed, work: sandbox.work }
}

/** Maps and sets as arrays, so the typed trace can be written down and read again. */
const plain = (_key: string, value: unknown): unknown => (value instanceof Map ? [...value] : value instanceof Set ? [...value] : value)

const writeResults = (dir: string, executed: Executed): void => {
  const { run } = executed
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${run.facts.dsh}.json`), `${JSON.stringify(run, null, 2)}\n`)
  writeFileSync(join(dir, `${run.facts.dsh}.md`), renderMarkdown(run))
  writeFileSync(join(dir, `${run.facts.dsh}.trace.json`), `${JSON.stringify({ seed: executed.seed, work: executed.work, trace: executed.trace }, plain, 2)}\n`)
}

export const exitCodeOf = (runs: readonly VersionRun[], broke: boolean): number => {
  const statuses = runs.map(run => statusOf(run.checks))
  if (broke || statuses.includes('fail')) return 1
  return statuses.includes('inconclusive') ? 3 : 0
}

export const main = async (args: readonly string[], installer: Installer = { installDsh }, seams: Context['seams'] = {}): Promise<number> => {
  const parsed = parseArgs(args, process.env, new Date())
  if (typeof parsed === 'string') {
    console.error(parsed)
    return 2
  }
  const options = parsed
  const planned = plannedRequests(buildScenario('seed', '/work'))
  console.log(`live-compat: model ${MODEL}; ${planned} requests planned per dsh version, cap ${REQUEST_CAP}; ${options.versions.length} versions, ${planned * options.versions.length} requests in all${options.driverCheck ? ' (driver check: a stub provider, 0 Claude requests)' : ''}`)
  console.log(`live-compat: results in ${options.resultsDir}`)
  const release = acquireLock()
  const teardown = createTeardown(message => { console.error(`cleanup failed: ${message}`) })
  teardown.add(release)
  const interrupt = new AbortController()
  let interruptedBy: keyof typeof SIGNAL_EXIT | undefined
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      interruptedBy ??= signal
      interrupt.abort()
      void teardown.run().then(() => process.exit(SIGNAL_EXIT[signal]))
    })
  }
  const runs: VersionRun[] = []
  let broke = false
  try {
    const swept = await sweepStale()
    for (const removed of swept.removed) console.log(`swept a stale run directory: ${removed}`)
    for (const refused of swept.refused) console.error(`sweep: ${refused}`)
    const runDir = createRunDir()
    teardown.add(() => { runDir.remove() })
    if (seams.holdTeardown !== undefined) teardown.add(seams.holdTeardown)
    const tarball = options.driverCheck ? undefined : await packBridge(REPO, join(runDir.path, 'pack'), interrupt.signal)
    const context: Context = { options, runDir, tarball, seed: randomBytes(SEED_BYTES).toString('hex'), teardown, interrupt: interrupt.signal, installer, seams }
    for (const [index, version] of options.versions.entries()) {
      const started = Date.now()
      try {
        const executed = await executeVersion(context, index, version)
        if (interrupt.signal.aborted) break
        const { run } = executed
        runs.push(run)
        writeResults(options.resultsDir, executed)
        console.log(`dsh ${version}: ${statusOf(run.checks).toUpperCase()} (${run.attempts} requests, ${Math.round((Date.now() - started) / MS_PER_SECOND)} s) ${run.checks.map(check => `${check.id}=${check.verdict}`).join(' ')}`)
      } catch (error) {
        if (interrupt.signal.aborted) break
        broke = true
        console.error(`dsh ${version}: the run broke: ${(error as Error).message}`)
      }
    }
    if (interrupt.signal.aborted) return SIGNAL_EXIT[interruptedBy ?? 'SIGINT']
    mkdirSync(options.resultsDir, { recursive: true })
    writeFileSync(join(options.resultsDir, 'summary.md'), renderSummary(runs))
    if (options.writeRecord) {
      const recordable = runs.filter(run => statusOf(run.checks) === 'pass')
      if (broke || recordable.length !== options.versions.length) console.error('not writing the record: every version must have passed')
      else {
        for (const run of recordable) updateRecordFile(RECORD_PATH, toRecordResult(run))
        console.log(`wrote ${RECORD_PATH}`)
      }
    }
  } finally {
    await teardown.run()
  }
  return exitCodeOf(runs, broke)
}
