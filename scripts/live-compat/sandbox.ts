/**
 * Everything on disk and in the process table: one run directory under the temp dir, one sandbox per dsh version inside
 * it, installs, the bridge tarball, and the guards that keep the run off a developer's own dsh. Setup and teardown are
 * idempotent: a run that died leaves a directory whose owner is dead, and the next run's sweep removes it with its
 * process group and its CLI transcripts.
 */

import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { promisify } from 'node:util'
import type { Facts } from './record.ts'

const run = promisify(execFile)

export const RUN_PREFIX = 'dsh-bridge-live-compat-run-'
const LOCK_NAME = 'dsh-bridge-live-compat.lock'
const INSTALL_LIMIT_MS = 300_000
const ADD_LIMIT_MS = 120_000
const KILL_GRACE_MS = 5_000
const KILL_POLL_MS = 100

/** A port the run must never listen on: the one a long-running dsh server on a developer's machine may hold, which this run must not disturb. ACP is stdio, so the run opens none. */
export const RESERVED_PORT = 3080

export interface Sandbox {
  readonly root: string
  readonly work: string
  readonly dshRoot: string
  readonly dshBin: string
  readonly env: NodeJS.ProcessEnv
  readonly patch: string
}

/** What a run leaves behind that a later run must be able to find: its process groups and its CLI transcript directories. */
interface Owner {
  readonly pid: number
  readonly groups: number[]
  readonly works: string[]
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** The directory the CLI keeps a working directory's transcripts in: its path with everything but letters and digits turned into `-`. */
export const encodeCwd = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-')

export const projectsDir = (): string => join(process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'), 'projects')

/**
 * The directory of this run's own transcripts: the one the encoded working directory names, or else the one entry whose name ends
 * with the encoded `<run directory>/<sandbox>/work`, which is unique to this sandbox. Never anything else: the projects directory belongs to every project the user has.
 */
export const ownTranscriptDir = (projects: string, work: string): string | undefined => {
  if (!basename(dirname(dirname(work))).startsWith(RUN_PREFIX) || !existsSync(projects)) return undefined
  const exact = join(projects, encodeCwd(work))
  if (existsSync(exact)) return exact
  const tail = encodeCwd(work.split(sep).slice(-3).join(sep))
  const named = readdirSync(projects).filter(entry => entry.endsWith(tail))
  return named.length === 1 ? join(projects, named[0]) : undefined
}

export const removeOwnTranscripts = (projects: string, work: string): boolean => {
  const own = ownTranscriptDir(projects, work)
  if (own === undefined) return false
  rmSync(own, { recursive: true, force: true })
  return true
}

const ownerFile = (runDir: string): string => join(runDir, 'owner.json')

const readOwner = (runDir: string): Owner | undefined => {
  try {
    return JSON.parse(readFileSync(ownerFile(runDir), 'utf8')) as Owner
  } catch {
    return undefined
  }
}

const writeOwner = (runDir: string, owner: Owner): void => writeFileSync(ownerFile(runDir), JSON.stringify(owner))

const groupAlive = (group: number): boolean => {
  try {
    process.kill(-group, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Ends a process group: SIGTERM, then SIGKILL, each given a grace period to take effect. */
export const killGroup = async (group: number): Promise<void> => {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(-group, signal)
    } catch {
      return
    }
    const until = Date.now() + KILL_GRACE_MS
    while (groupAlive(group) && Date.now() < until) await sleep(KILL_POLL_MS)
    if (!groupAlive(group)) return
  }
}

/** Removes the run directories of runs that are no longer alive, with what they left running and on disk. Returns what it removed. */
export const sweepStale = async (base = tmpdir()): Promise<string[]> => {
  const removed: string[] = []
  for (const name of readdirSync(base).filter(entry => entry.startsWith(RUN_PREFIX))) {
    const runDir = join(base, name)
    const owner = readOwner(runDir)
    if (owner !== undefined && alive(owner.pid)) continue
    for (const group of owner?.groups ?? []) await killGroup(group)
    for (const work of owner?.works ?? []) removeOwnTranscripts(projectsDir(), work)
    rmSync(runDir, { recursive: true, force: true })
    removed.push(runDir)
  }
  return removed
}

const takeFile = (path: string): boolean => {
  try {
    writeFileSync(path, String(process.pid), { flag: 'wx' })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  }
}

/** One run at a time: a lock file naming the pid, taken exclusively, and taken over only from a dead owner. */
export const acquireLock = (base = tmpdir()): (() => void) => {
  const path = join(base, LOCK_NAME)
  for (let attempt = 0; attempt < 2; attempt++) {
    if (takeFile(path)) return () => rmSync(path, { force: true })
    const holder = Number(readFileSync(path, 'utf8'))
    if (alive(holder)) throw new Error(`another live-compat run is in progress (pid ${holder})`)
    rmSync(path, { force: true })
  }
  throw new Error(`could not take ${path}`)
}

export interface RunDir {
  readonly path: string
  addGroup(group: number): void
  addWork(work: string): void
}

export const createRunDir = (): RunDir => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), RUN_PREFIX)))
  const owner: Owner = { pid: process.pid, groups: [], works: [] }
  writeOwner(path, owner)
  return {
    path,
    addGroup: group => { owner.groups.push(group); writeOwner(path, owner) },
    addWork: work => { owner.works.push(work); writeOwner(path, owner) },
  }
}

const tail = (text: string): string => text.trim().split('\n').slice(-12).join('\n')

const failure = (what: string, error: unknown): Error => {
  const { stderr, message } = error as { stderr?: string; message: string }
  return new Error(`${what} failed: ${tail(stderr ?? message)}`, { cause: error })
}

export interface Layout {
  readonly sandbox: Sandbox
  readonly dshPackage: string
}

const PATCH = (provider: string, model: string, plugins: readonly string[]): string => [
  '- id: acp',
  '  config:',
  `    provider: ${provider}`,
  `    model: ${model}`,
  '- insert:',
  ...plugins,
  '',
].join('\n')

const OBSERVER_PLUGIN = ['    - id: livecompat-observer', '      name: ./observer.mjs']
const STUB_PLUGIN = ['    - id: livecompat-stub', '      name: ./stub-provider.mjs', '      inject: [llm]']

export const workPathOf = (runDir: string, name: string): string => join(runDir, name, 'work')

/** The sandbox for one dsh version: dsh installed under it, the working directory, and the patch that sets the profile up. DSH_HOME and its kin point inside; HOME is left alone so the Claude login works. */
export const createSandbox = (runDir: RunDir, name: string, files: Readonly<Record<string, string>>, provider: string, model: string, stub: boolean): Sandbox => {
  const root = join(runDir.path, name)
  const work = workPathOf(runDir.path, name)
  mkdirSync(work, { recursive: true })
  for (const [file, content] of Object.entries(files)) writeFileSync(join(work, file), content)
  runDir.addWork(work)
  const here = import.meta.dirname
  writeFileSync(join(root, 'observer.mjs'), readFileSync(join(here, 'observer.mjs')))
  if (stub) writeFileSync(join(root, 'stub-provider.mjs'), readFileSync(join(here, 'stub-provider.mjs')))
  const patch = join(root, 'live-compat.patch.yml')
  writeFileSync(patch, PATCH(provider, model, [...(stub ? STUB_PLUGIN : []), ...OBSERVER_PLUGIN]))
  const dshRoot = join(root, 'dsh')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_HOME: join(root, 'home'),
    DSH_AGENTS_HOME: join(root, 'agents'),
    XDG_CONFIG_HOME: join(root, 'xdg'),
    LIVE_COMPAT_DSH_LLM_ENTRY: join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js'),
  }
  return { root, work, dshRoot, dshBin: join(dshRoot, 'node_modules', '.bin', 'dsh'), env, patch }
}

/** Throws unless every variable that tells dsh where its state lives points inside the sandbox, and HOME is the one the Claude login is under. */
export const assertIsolated = (sandbox: Sandbox): void => {
  for (const variable of ['DSH_HOME', 'DSH_AGENTS_HOME', 'XDG_CONFIG_HOME']) {
    const value = sandbox.env[variable]
    if (value === undefined || !value.startsWith(`${sandbox.root}${sep}`)) throw new Error(`${variable} is not inside the sandbox: ${value ?? 'unset'}`)
  }
  if (sandbox.env['HOME'] !== process.env['HOME']) throw new Error('HOME differs from the caller\'s, so the Claude login would not be the one in use')
}

export const installDsh = async (sandbox: Sandbox, version: string): Promise<void> => {
  mkdirSync(sandbox.dshRoot, { recursive: true })
  try {
    await run('npm', ['install', '--prefix', sandbox.dshRoot, `@deepseek-ai/dsh@${version}`, '--no-audit', '--no-fund', '--loglevel=error'], { timeout: INSTALL_LIMIT_MS })
  } catch (error) {
    throw failure(`npm install of @deepseek-ai/dsh@${version}`, error)
  }
}

/** Packs the bridge from the working tree as npm would publish it. `--ignore-scripts`: prepack would run the whole suite. */
export const packBridge = async (repo: string, into: string): Promise<string> => {
  mkdirSync(into, { recursive: true })
  try {
    const { stdout } = await run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', into], { cwd: repo })
    const [{ filename }] = JSON.parse(stdout) as [{ filename: string }]
    return join(into, filename)
  } catch (error) {
    throw failure('npm pack of the bridge', error)
  }
}

/** Adds the bridge tarball to the sandbox's acp profile, as a user would with `dsh plugin add`. */
export const addBridge = async (sandbox: Sandbox, tarball: string): Promise<void> => {
  try {
    await run(sandbox.dshBin, ['plugin', '--profile', 'acp', 'add', `file:${tarball}`], { env: sandbox.env, cwd: sandbox.work, timeout: ADD_LIMIT_MS })
  } catch (error) {
    throw failure('dsh plugin add of the bridge', error)
  }
}

const versionOf = (path: string): string => (JSON.parse(readFileSync(path, 'utf8')) as { version: string }).version

const scoped = (sandbox: Sandbox, name: string): string => join(sandbox.dshRoot, 'node_modules', '@deepseek-ai', name, 'package.json')

/** The Agent SDK the bridge resolves in the sandbox's acp profile: pnpm hoists it beside the bridge, where a plain module lookup from the bridge finds it. */
const sdkPackage = (sandbox: Sandbox): { version: string; claudeCodeVersion: string } | undefined => {
  const path = join(sandbox.env['DSH_HOME'] ?? '', 'profiles', 'acp', 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as { version: string; claudeCodeVersion: string } : undefined
}

const git = (repo: string, ...args: string[]): string => {
  const out = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${out.stderr.trim()}`)
  return out.stdout.trim()
}

export const factsOf = (repo: string, sandbox: Sandbox, dsh: string, bridgeInstalled: boolean): Facts => {
  const sdk = bridgeInstalled ? sdkPackage(sandbox) : undefined
  if (bridgeInstalled && sdk === undefined) throw new Error('the bridge is installed in the sandbox but its Agent SDK was not found beside it, so the record could not name the SDK and CLI')
  return {
    dsh,
    dshLlm: versionOf(scoped(sandbox, 'dsh-llm')),
    cordis: versionOf(scoped(sandbox, 'cordis')),
    bridgeVersion: versionOf(join(repo, 'package.json')),
    bridgeCommit: git(repo, 'rev-parse', 'HEAD'),
    bridgeDirty: git(repo, 'status', '--porcelain', '--untracked-files=no') !== '',
    sdk: sdk?.version ?? 'n/a',
    cli: sdk?.claudeCodeVersion ?? 'n/a',
    node: process.versions.node,
  }
}

export interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly comm: string
}

export const parsePs = (output: string): ProcessRow[] => output.split('\n').flatMap(line => {
  const found = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
  return found === null ? [] : [{ pid: Number(found[1]), ppid: Number(found[2]), comm: basename(found[3].trim()) }]
})

export const descendantsOf = (rows: readonly ProcessRow[], root: number): ProcessRow[] => {
  const found: ProcessRow[] = []
  const queue = [root]
  while (queue.length > 0) {
    const parent = queue.shift()
    for (const row of rows.filter(candidate => candidate.ppid === parent)) {
      found.push(row)
      queue.push(row.pid)
    }
  }
  return found
}

export const processTable = (): ProcessRow[] => {
  const listing = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' })
  if (listing.status !== 0) throw new Error(`ps failed: ${listing.stderr.trim()}`)
  return parsePs(listing.stdout)
}

/** The ports a process tree listens on, or undefined where lsof cannot say. */
export const listeningPorts = (pids: readonly number[]): number[] | undefined => {
  if (pids.length === 0) return []
  const listing = spawnSync('lsof', ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-p', pids.join(',')], { encoding: 'utf8' })
  if (listing.error !== undefined) return undefined
  return [...listing.stdout.matchAll(/:(\d+) \(LISTEN\)/g)].map(found => Number(found[1]))
}
