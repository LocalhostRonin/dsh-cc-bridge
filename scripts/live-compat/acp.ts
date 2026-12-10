/**
 * The one driver: dsh as an Agent Client Protocol agent over stdio (`dsh --profile acp`), one long-lived process, with the
 * observer plugin's pipe on fd 3. Every message from either pipe is parsed at once into a typed event and appended to one
 * ordered log; waiting means waiting for an event in that log, with a deadline. This file is where dsh's version-specific
 * surface lives: the profile name, the `session/*` methods, and the observer's event names.
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { parseAcpLine, parseModelOptions, parseObserverLine } from './events.ts'
import type { AcpMessage, ModelOptions, ObserverEvent, ParseError } from './events.ts'
import { claimLeader, descendantsOf, killGroup, liveProcesses, processTable, signalGroup } from './sandbox.ts'
import type { GroupClaim, Member, Sandbox } from './sandbox.ts'

export type Seen =
  | { readonly src: 'obs'; readonly event: ObserverEvent }
  | { readonly src: 'acp'; readonly message: AcpMessage }
  | { readonly src: 'error'; readonly error: ParseError }

const BOOT_LIMIT_MS = 60_000
const HANDSHAKE_LIMIT_MS = 30_000
const CLOSE_LIMIT_MS = 10_000
const EXIT_LIMIT_MS = 15_000
const CLAIM_ATTEMPTS = 5
const CLAIM_RETRY_MS = 100
const CLI_COMMAND = 'claude'
const METHOD_NOT_FOUND = -32601

interface Pending {
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
}

interface Waiter {
  readonly test: (item: Seen) => boolean
  readonly settle: (item: Seen) => void
  readonly fail: (error: Error) => void
}

export interface Dsh {
  readonly pid: number
  /** Everything seen so far, in arrival order. */
  readonly seen: readonly Seen[]
  start(): Promise<void>
  newSession(cwd: string): Promise<ModelOptions>
  /**
   * Sends one prompt and resolves with the stop reason when dsh answers it. `overBudget` is asked as each event arrives while
   * the prompt is out; the first time it says yes the prompt is cancelled, with no wait for anything else to be seen.
   */
  prompt(text: string, limitMs: number, overBudget?: (seen: readonly Seen[]) => boolean): Promise<string>
  cancel(): void
  untilSeen(test: (item: Seen) => boolean, limitMs: number, what: string, from?: number): Promise<Seen>
  /** CLI processes under dsh, or undefined when there is no CLI to count (the driver check). */
  cliProcesses(): number | undefined
  /** Every command name in dsh's process tree, for the record of what was and was not recognised. */
  processNames(): string[]
  /** Closes dsh's input and waits for it to leave; ends its process group if anything of it is left, when that group is proven to be dsh's. */
  stop(): Promise<{ readonly exitCode: number | null; readonly stderr: string; readonly groupRefused: string | undefined }>
}

const linesOf = (stream: Readable, onLine: (line: string) => void): void => {
  createInterface({ input: stream }).on('line', onLine)
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** What a test replaces: how the process table is read, and how long `stop` waits for dsh to leave once its input is closed. */
export interface DriverSeams {
  readonly processes?: () => Member[] | undefined
  readonly exitLimitMs?: number
}

/**
 * Starts dsh as the leader of its own process group and returns it only once that group is recorded: the leader's start time is
 * read from the process table (a few tries, for a read that fails once) and held to the proof a later signal needs, then
 * `registerGroup` writes it where a later run's sweep will find it. If that cannot be done dsh is ended by the handle held
 * here (its own pid, which is its group's id) and this throws, so no run goes on with a group that nothing records.
 */
export const startDsh = async (sandbox: Sandbox, registerGroup: (claim: GroupClaim) => void, hasCli: boolean, seams: DriverSeams = {}): Promise<Dsh> => {
  const { processes = liveProcesses, exitLimitMs = EXIT_LIMIT_MS } = seams
  const child = spawn(sandbox.dshBin, ['--profile', 'acp', '--patch', sandbox.patch], {
    cwd: sandbox.work, env: sandbox.env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  })
  const pid = child.pid
  if (pid === undefined) throw new Error('dsh did not start')

  const seen: Seen[] = []
  const waiters = new Set<Waiter>()
  const pending = new Map<number, Pending>()
  const titles = new Map<string, string>()
  let nextId = 0
  let sessionId: string | undefined
  let guard: ((seen: readonly Seen[]) => boolean) | undefined
  let stderr = ''
  let exited: { readonly code: number | null } | undefined

  const push = (item: Seen): void => {
    seen.push(item)
    if (guard?.(seen) === true) {
      guard = undefined
      cancel()
    }
    for (const waiter of [...waiters]) {
      if (waiter.test(item)) {
        waiters.delete(waiter)
        waiter.settle(item)
      }
    }
  }

  const write = (message: Record<string, unknown>): void => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  const cancel = (): void => {
    write({ method: 'session/cancel', params: { sessionId } })
  }

  const answer = (message: Extract<AcpMessage, { kind: 'request' }>): void => {
    if (message.method === 'session/request_permission') {
      const allowed = message.toolCallId !== undefined && titles.get(message.toolCallId) === 'read'
      write({ id: message.id, result: { outcome: { outcome: 'selected', optionId: allowed ? 'allow-once' : 'reject-once' } } })
    } else {
      write({ id: message.id, error: { code: METHOD_NOT_FOUND, message: `the harness does not implement ${message.method}` } })
    }
  }

  const onAcp = (message: AcpMessage): void => {
    if (message.kind === 'response' || message.kind === 'failure') {
      const waiting = pending.get(message.id)
      pending.delete(message.id)
      if (message.kind === 'response') waiting?.resolve(message.result)
      else waiting?.reject(new Error(message.message))
      return
    }
    if (message.kind === 'update' && message.update.kind === 'tool-call') titles.set(message.update.id, message.update.title)
    if (message.kind === 'request') answer(message)
    push({ src: 'acp', message })
  }

  linesOf(child.stdout, line => {
    const parsed = parseAcpLine(line)
    if (parsed.ok) onAcp(parsed.value)
    else push({ src: 'error', error: parsed.error })
  })
  const pipe = child.stdio[3] as Readable | null | undefined
  if (pipe === null || pipe === undefined) throw new Error('dsh has no fd 3 pipe')
  linesOf(pipe, line => {
    const parsed = parseObserverLine(line)
    push(parsed.ok ? { src: 'obs', event: parsed.value } : { src: 'error', error: parsed.error })
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk.toString()}`.slice(-4000) })
  const left = new Promise<void>(resolve => {
    child.once('exit', code => {
      exited = { code }
      for (const waiting of pending.values()) waiting.reject(new Error(`dsh exited (code ${code ?? 'none'}) with requests unanswered`))
      pending.clear()
      for (const waiter of [...waiters]) waiter.fail(new Error(`dsh exited (code ${code ?? 'none'}) while the harness was waiting`))
      waiters.clear()
      resolve()
    })
  })
  child.once('error', error => {
    for (const waiting of pending.values()) waiting.reject(error)
    pending.clear()
  })

  const untilLeft = async (): Promise<void> => {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, exitLimitMs) })
    await Promise.race([left, late])
    clearTimeout(timer)
  }

  /** The claim on dsh's group, recorded; undefined when dsh left before it could be read; thrown with the reason when the group cannot be proven. */
  const recordGroup = async (): Promise<GroupClaim | undefined> => {
    let why = ''
    for (let attempt = 1; attempt <= CLAIM_ATTEMPTS; attempt++) {
      const found = claimLeader(pid, sandbox.root, processes)
      if (found.kind === 'claim') {
        registerGroup(found.claim)
        return found.claim
      }
      if (found.kind === 'gone') return undefined
      why = found.why
      if (attempt < CLAIM_ATTEMPTS) await sleep(CLAIM_RETRY_MS)
    }
    throw new Error(why)
  }
  const claim = await recordGroup().catch(async (error: unknown) => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // nothing of the group is left
    }
    await untilLeft()
    throw new Error(`dsh was ended because its process group could not be recorded: ${(error as Error).message}`, { cause: error })
  })
  const atExit = (): void => {
    if (claim !== undefined) signalGroup(claim, 'SIGKILL')
  }
  process.once('exit', atExit)

  const untilSeen: Dsh['untilSeen'] = (test, limitMs, what, from = 0) => new Promise((resolve, reject) => {
    const early = seen.slice(from).find(test)
    if (early !== undefined) {
      resolve(early)
      return
    }
    if (exited !== undefined) {
      reject(new Error(`dsh has exited (code ${exited.code ?? 'none'}), so ${what} will not come`))
      return
    }
    const timer = setTimeout(() => {
      waiters.delete(waiter)
      reject(new Error(`deadline of ${limitMs} ms passed waiting for ${what}`))
    }, limitMs)
    const waiter: Waiter = { test, settle: item => { clearTimeout(timer); resolve(item) }, fail: error => { clearTimeout(timer); reject(error) } }
    waiters.add(waiter)
  })

  const request = (method: string, params: Record<string, unknown>, limitMs: number): Promise<unknown> => new Promise((resolve, reject) => {
    nextId += 1
    const id = nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`deadline of ${limitMs} ms passed waiting for the answer to ${method}`))
    }, limitMs)
    pending.set(id, { resolve: result => { clearTimeout(timer); resolve(result) }, reject: error => { clearTimeout(timer); reject(error) } })
    write({ id, method, params })
  })

  return {
    pid,
    seen,
    async start() {
      await untilSeen(item => item.src === 'obs' && item.event.t === 'observer-up', BOOT_LIMIT_MS, 'the observer plugin to load')
      await request('initialize', { protocolVersion: 1, clientCapabilities: {} }, HANDSHAKE_LIMIT_MS)
    },
    async newSession(cwd) {
      const result = await request('session/new', { cwd, mcpServers: [] }, BOOT_LIMIT_MS)
      const id = (result as { sessionId?: unknown } | null)?.sessionId
      if (typeof id !== 'string') throw new Error('session/new returned no sessionId')
      sessionId = id
      const options = parseModelOptions(result)
      if (!options.ok) throw new Error(options.error.why)
      return options.value
    },
    async prompt(text, limitMs, overBudget) {
      guard = overBudget
      try {
        const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, limitMs)
        const stop = (result as { stopReason?: unknown } | null)?.stopReason
        if (typeof stop !== 'string') throw new Error('session/prompt returned no stopReason')
        return stop
      } finally {
        guard = undefined
      }
    },
    cancel,
    untilSeen,
    cliProcesses: () => (hasCli ? descendantsOf(processTable(), pid).filter(row => row.comm === CLI_COMMAND).length : undefined),
    processNames: () => [...new Set(descendantsOf(processTable(), pid).map(row => row.comm))].sort(),
    async stop() {
      if (sessionId !== undefined && exited === undefined) await request('session/close', { sessionId }, CLOSE_LIMIT_MS).catch(() => undefined)
      child.stdin.end()
      if (exited === undefined) await untilLeft()
      const groupRefused = claim === undefined ? undefined : await killGroup(claim)
      process.off('exit', atExit)
      return { exitCode: exited?.code ?? null, stderr, groupRefused }
    },
  }
}
