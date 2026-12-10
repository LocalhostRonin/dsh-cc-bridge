/**
 * Everything on disk and in the process table: one run directory under the temp dir, one sandbox per dsh version inside
 * it, installs, the bridge tarball, and the guards that keep the run off a developer's own dsh. Setup and teardown are
 * idempotent: a run that died leaves a directory whose owner is dead, and the next run's sweep removes it with its
 * process group and its CLI transcripts. Nothing is signalled or removed that is not proven to be this run's own.
 */

import { execFile, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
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

/**
 * A process group a run started and the proof that it is still that group: its id (the leader's pid), the time the leader
 * started, and the sandbox directory that every process of the run has in its command line or as its working directory.
 * A pid is reused after a reboot or a wrap, so the id alone says nothing about who holds it now.
 */
export interface GroupClaim {
  readonly pgid: number
  readonly start: string
  readonly root: string
}

/** What a run leaves behind that a later run must be able to find: its process groups and its CLI transcript directories. */
interface Owner {
  readonly pid: number
  readonly groups: GroupClaim[]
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

const RUN_NAME = new RegExp(`^${RUN_PREFIX}[A-Za-z0-9]+$`)
const VERSION_DIR = /^v\d+$/

/** The temp directory as the file system names it: the parent of every run directory, as `createRunDir` makes them. */
export const tempBase = (): string => realpathSync(tmpdir())

/** The last three segments of a working directory that is exactly `<base>/<run directory>/v<n>/work` (`base` is absolute and normalised, so a path equal to it plus that tail is too), which name the run uniquely; undefined for any other path. */
const runTail = (work: string, base: string): string | undefined => {
  const [run, version, last] = work.split(sep).slice(-3)
  const shaped = RUN_NAME.test(run) && VERSION_DIR.test(version) && last === 'work'
  return shaped && dirname(dirname(dirname(work))) === base ? [run, version, last].join(sep) : undefined
}

/**
 * The directory of this run's own transcripts: a direct child of the projects directory, never a link, named by the encoded
 * working directory or else the one entry that ends with the encoded `<run directory>/<sandbox>/work`, which is unique to this
 * sandbox. A working directory in any other form (not a sandbox's own, not directly under `base`, the temp directory) names nothing: the projects directory belongs to every project the user has.
 */
export const ownTranscriptDir = (projects: string, work: string, base = tempBase()): string | undefined => {
  const tail = runTail(work, base)
  if (tail === undefined || !existsSync(projects)) return undefined
  const exact = encodeCwd(work)
  const named = existsSync(join(projects, exact)) ? [exact] : readdirSync(projects).filter(entry => entry.endsWith(`-${encodeCwd(tail)}`))
  if (named.length !== 1) return undefined
  const dir = join(projects, named[0])
  return lstatSync(dir).isDirectory() ? dir : undefined
}

export const removeOwnTranscripts = (projects: string, work: string, base = tempBase()): boolean => {
  const own = ownTranscriptDir(projects, work, base)
  if (own === undefined) return false
  rmSync(own, { recursive: true, force: true })
  return true
}

const OWNER_FILE = 'owner.json'

const ownerFile = (runDir: string): string => join(runDir, OWNER_FILE)

const claimOf = (value: unknown, runDir: string): GroupClaim | undefined => {
  if (typeof value !== 'object' || value === null) return undefined
  const { pgid, start, root } = value as Record<string, unknown>
  const known = typeof pgid === 'number' && Number.isInteger(pgid) && pgid > 1 && typeof start === 'string' && typeof root === 'string'
  return known && dirname(root) === runDir ? { pgid, start, root } : undefined
}

/** The owner file of a run directory, with the group entries that are no claim of this run directory set aside: a bare group number, or a root outside the run directory, proves nothing. */
const readOwner = (runDir: string): { readonly owner: Owner; readonly dropped: unknown[] } | undefined => {
  try {
    const raw = JSON.parse(readFileSync(ownerFile(runDir), 'utf8')) as { pid?: unknown; groups?: unknown; works?: unknown }
    if (typeof raw.pid !== 'number' || !Array.isArray(raw.groups) || !Array.isArray(raw.works)) return undefined
    const real = realpathSync(runDir)
    const listed: unknown[] = raw.groups
    const claims = listed.map(group => claimOf(group, real))
    return {
      owner: { pid: raw.pid, groups: claims.filter(claim => claim !== undefined), works: raw.works.filter(work => typeof work === 'string') },
      dropped: listed.filter((_group, index) => claims[index] === undefined),
    }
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

/** One live process as the process table gives it: with its group, the time it started, and its whole command line. */
export interface Member {
  readonly pid: number
  readonly pgid: number
  readonly start: string
  readonly command: string
}

const MEMBER_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/

export const parseMembers = (output: string): Member[] => output.split('\n').flatMap(line => {
  const found = MEMBER_LINE.exec(line)
  return found === null ? [] : [{ pid: Number(found[1]), pgid: Number(found[2]), start: found[3].replaceAll(/\s+/g, ' '), command: found[4] }]
})

/** Every live process, or undefined when the process table cannot be read. */
export const liveProcesses = (): Member[] | undefined => {
  const listing = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,pgid=,lstart=,command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
  return listing.status === 0 ? parseMembers(listing.stdout) : undefined
}

/** The working directory of a process, or undefined where neither /proc nor lsof can say. */
export const cwdOf = (pid: number): string | undefined => {
  try {
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch {
    const listing = spawnSync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', String(pid)], { encoding: 'utf8' })
    return listing.status === 0 ? /^n(.+)$/m.exec(listing.stdout)?.[1] : undefined
  }
}

/** Whether `child` is `root` or inside it. */
const within = (child: string | undefined, root: string): boolean => child === root || child?.startsWith(`${root}${sep}`) === true

/** Whether a command line names a path inside `root`: the sandbox directory followed by a separator, so `v1` is not taken for `v10`. */
const names = (command: string, root: string): boolean => command.includes(`${root}${sep}`)

export type Ownership =
  | { readonly proven: true; readonly alive: boolean }
  | { readonly proven: false; readonly why: string }

/**
 * Whether the processes now holding a group id are the claim's. A group with no member is gone. With its leader alive, the
 * leader must have started when the claim says and carry the sandbox directory in its command line: a reused id fails
 * the first and an unrelated process the second. With the leader gone (its children outlive it), every remaining member
 * must carry the directory in its command line or work inside it. Anything else is unproven, and unproven is never signalled.
 */
export const ownershipOf = (claim: GroupClaim, processes: readonly Member[], workingDirectory: (pid: number) => string | undefined): Ownership => {
  const members = processes.filter(member => member.pgid === claim.pgid)
  if (members.length === 0) return { proven: true, alive: false }
  const leader = members.find(member => member.pid === claim.pgid)
  if (leader !== undefined) {
    if (leader.start !== claim.start) return { proven: false, why: `pid ${leader.pid} started ${leader.start}, not ${claim.start}: the group id was reused` }
    return names(leader.command, claim.root) ? { proven: true, alive: true } : { proven: false, why: `the leader's command line does not name ${claim.root}` }
  }
  const stranger = members.find(member => !names(member.command, claim.root) && !within(workingDirectory(member.pid), claim.root))
  return stranger === undefined ? { proven: true, alive: true } : { proven: false, why: `pid ${stranger.pid} (${stranger.command.slice(0, 60)}) neither runs from nor works in ${claim.root}` }
}

export type Claimed =
  | { readonly kind: 'claim'; readonly claim: GroupClaim }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unproven'; readonly why: string }

/**
 * The claim on the group a run has just started with `pgid` as its leader and `root` in its command line, made from one read
 * of the process table and held to the same proof a later signal is. `gone` means the table, which does list this process,
 * has no process of that group: the leader left before it could be read, and nothing of the group can remain. Anything
 * else that is not a proven group is `unproven`, and a caller never goes on with a group it could not claim.
 */
export const claimLeader = (pgid: number, root: string, table: () => Member[] | undefined = liveProcesses): Claimed => {
  const processes = table()
  if (processes === undefined) return { kind: 'unproven', why: 'the process table could not be read' }
  if (!processes.some(member => member.pid === process.pid)) return { kind: 'unproven', why: 'the process table does not list this process, so it is not a table to prove anything from' }
  const leader = processes.find(member => member.pid === pgid && member.pgid === pgid)
  if (leader === undefined) {
    return processes.some(member => member.pgid === pgid) ? { kind: 'unproven', why: `the leader of group ${pgid} is not in the process table, though other members are` } : { kind: 'gone' }
  }
  const claim: GroupClaim = { pgid, start: leader.start, root }
  const owned = ownershipOf(claim, processes, cwdOf)
  return owned.proven ? { kind: 'claim', claim } : { kind: 'unproven', why: owned.why }
}

export type Signalled = 'sent' | 'gone' | { readonly refused: string }

/** Signals a group only if the process table, read now, proves it is the claim's. `table` is how the table is read. */
export const signalGroup = (claim: GroupClaim, signal: NodeJS.Signals, table: () => Member[] | undefined = liveProcesses): Signalled => {
  const processes = table()
  if (processes === undefined) return { refused: 'the process table could not be read' }
  const owned = ownershipOf(claim, processes, cwdOf)
  if (!owned.proven) return { refused: owned.why }
  if (!owned.alive) return 'gone'
  try {
    process.kill(-claim.pgid, signal)
    return 'sent'
  } catch {
    return 'gone'
  }
}

/** Ends a claimed group: SIGTERM, then SIGKILL, each sent only after the claim is proven again and given a grace period to take effect. Returns why it refused, if it did. */
export const killGroup = async (claim: GroupClaim, table: () => Member[] | undefined = liveProcesses, graceMs = KILL_GRACE_MS): Promise<string | undefined> => {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    const sent = signalGroup(claim, signal, table)
    if (sent === 'gone') return undefined
    if (sent !== 'sent') return sent.refused
    const until = Date.now() + graceMs
    while (groupAlive(claim.pgid) && Date.now() < until) await sleep(KILL_POLL_MS)
    if (!groupAlive(claim.pgid)) return undefined
  }
  return undefined
}

export interface Swept {
  readonly removed: string[]
  /** What the sweep would not touch because it could not prove it belonged to a dead run, one line each. */
  readonly refused: string[]
}

/** Removes the run directories of runs that are no longer alive, with what they left running and on disk. */
export const sweepStale = async (base = tempBase()): Promise<Swept> => {
  const swept: Swept = { removed: [], refused: [] }
  for (const name of readdirSync(base).filter(entry => entry.startsWith(RUN_PREFIX))) {
    const runDir = join(base, name)
    const read = readOwner(runDir)
    if (read !== undefined && alive(read.owner.pid)) continue
    swept.refused.push(...(read?.dropped ?? []).map(entry => `${runDir}: a group entry that is not a claim of this run: ${JSON.stringify(entry)}`))
    for (const claim of read?.owner.groups ?? []) {
      const refused = await killGroup(claim)
      if (refused !== undefined) swept.refused.push(`${runDir}: group ${claim.pgid} left alone: ${refused}`)
    }
    for (const work of read?.owner.works ?? []) {
      if (dirname(dirname(work)) === runDir) removeOwnTranscripts(projectsDir(), work, base)
      else swept.refused.push(`${runDir}: a working directory that is not inside this run directory, its transcripts left alone: ${work}`)
    }
    rmSync(runDir, { recursive: true, force: true })
    swept.removed.push(runDir)
  }
  return swept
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
  addGroup(claim: GroupClaim): void
  addWork(work: string): void
  /** Removes everything in the run directory, the owner file last, so a removal that fails part way still leaves what a later sweep needs. */
  remove(): void
}

export const createRunDir = (): RunDir => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), RUN_PREFIX)))
  const owner: Owner = { pid: process.pid, groups: [], works: [] }
  writeOwner(path, owner)
  return {
    path,
    addGroup: claim => { owner.groups.push(claim); writeOwner(path, owner) },
    addWork: work => { owner.works.push(work); writeOwner(path, owner) },
    remove: () => {
      for (const entry of readdirSync(path).filter(name => name !== OWNER_FILE)) rmSync(join(path, entry), { recursive: true, force: true })
      rmSync(ownerFile(path), { force: true })
      rmdirSync(path)
    },
  }
}

export type Undo = () => void | Promise<void>

export interface Teardown {
  /** Registers a step and returns the way to withdraw it once it has been done early. Throws once teardown has begun: nothing new is set up after that. */
  add(step: Undo): () => void
  /** Does every step, the last registered first, so what was started last stops first: a process is gone before the directory it writes to is, and the lock is released last. A second call waits for the first. */
  run(): Promise<void>
}

export const createTeardown = (report: (message: string) => void): Teardown => {
  const steps = new Set<Undo>()
  let running: Promise<void> | undefined
  return {
    add: step => {
      if (running !== undefined) throw new Error('the run is being torn down')
      steps.add(step)
      return () => { steps.delete(step) }
    },
    run: () => {
      running ??= (async () => {
        for (const step of [...steps].toReversed()) {
          try {
            await step()
          } catch (error) {
            report((error as Error).message)
          }
        }
      })()
      return running
    },
  }
}

const tail = (text: string): string => text.trim().split('\n').slice(-12).join('\n')

const failure = (what: string, error: unknown): Error => {
  const { stderr, message } = error as { stderr?: string; message: string }
  return new Error(`${what} failed: ${tail(stderr ?? message)}`, { cause: error })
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

/** Installs dsh into the sandbox. `signal` ends the install if the run is interrupted, so no npm is left writing into a directory that is being removed. */
export const installDsh = async (sandbox: Sandbox, version: string, signal?: AbortSignal): Promise<void> => {
  mkdirSync(sandbox.dshRoot, { recursive: true })
  try {
    await run('npm', ['install', '--prefix', sandbox.dshRoot, `@deepseek-ai/dsh@${version}`, '--no-audit', '--no-fund', '--loglevel=error'], { timeout: INSTALL_LIMIT_MS, signal })
  } catch (error) {
    throw failure(`npm install of @deepseek-ai/dsh@${version}`, error)
  }
}

/** Packs the bridge from the working tree as npm would publish it. `--ignore-scripts`: prepack would run the whole suite. */
export const packBridge = async (repo: string, into: string, signal?: AbortSignal): Promise<string> => {
  mkdirSync(into, { recursive: true })
  try {
    const { stdout } = await run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', into], { cwd: repo, signal })
    const [{ filename }] = JSON.parse(stdout) as [{ filename: string }]
    return join(into, filename)
  } catch (error) {
    throw failure('npm pack of the bridge', error)
  }
}

/** Adds the bridge tarball to the sandbox's acp profile, as a user would with `dsh plugin add`. */
export const addBridge = async (sandbox: Sandbox, tarball: string, signal?: AbortSignal): Promise<void> => {
  try {
    await run(sandbox.dshBin, ['plugin', '--profile', 'acp', 'add', `file:${tarball}`], { env: sandbox.env, cwd: sandbox.work, timeout: ADD_LIMIT_MS, signal })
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
