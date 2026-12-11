/**
 * The one driver: dsh as an Agent Client Protocol agent over stdio (`dsh --profile acp`), one long-lived process, with the
 * observer plugin's pipe on fd 3. Every message from either pipe is parsed at once into a typed event and appended to one
 * ordered log; waiting means waiting for an event in that log, with a deadline. This file is where dsh's version-specific
 * surface lives: the profile name, the `session/*` methods, and the observer's event names.
 */

import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { parseAcpLine, parseModelOptions, parseObserverLine } from './events.ts'
import type { AcpMessage, ModelOptions, ObserverEvent, ParseError } from './events.ts'
import { leadGroup, reapedWithin, runningId } from './group.ts'
import { descendantsOf, groupAlive, liveProcesses, processTable } from './sandbox.ts'
import type { GroupClaim, Member, Sandbox, Teardown } from './sandbox.ts'

export type Seen =
  | { readonly src: 'obs'; readonly event: ObserverEvent }
  | { readonly src: 'acp'; readonly message: AcpMessage }
  | { readonly src: 'error'; readonly error: ParseError }

const BOOT_LIMIT_MS = 60_000
const HANDSHAKE_LIMIT_MS = 30_000
const CLOSE_LIMIT_MS = 10_000
const EXIT_LIMIT_MS = 15_000
const REAP_LIMIT_MS = 5_000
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
  /**
   * Closes dsh's input and waits for it to leave, ends its process group if it has not, and says how it left, and how many
   * processes were still in its group when it left on its own (undefined when it was ended instead, or the process table could
   * not say). A second call finds it gone and says the same.
   */
  stop(): Promise<{ readonly exitCode: number | null; readonly stderr: string; readonly left: number | undefined }>
}

const linesOf = (stream: Readable, onLine: (line: string) => void): void => {
  createInterface({ input: stream }).on('line', onLine)
}

/** What a test replaces: how the process table is read (the start time written to the owner file, the count of what dsh left) and for how long a read may go unanswered, and how long `stop` waits for dsh to leave once its input is closed. */
export interface DriverSeams {
  readonly processes?: () => Member[] | undefined
  readonly psLimitMs?: number
  readonly exitLimitMs?: number
}

/** The boundary error a failed write to dsh's input is. A write that meets dsh already gone (a teardown ended it) fails with EPIPE, which is no error: its exit settles whatever was waiting for it. */
const stdinFailure = (error: Error): ParseError | undefined => ((error as NodeJS.ErrnoException).code === 'EPIPE' ? undefined : { source: 'acp', why: `writing to dsh failed: ${error.message}` })

/** What is still in a group whose leader has just been reaped, from the process table. An empty group costs no table read. Undefined when the table cannot say. */
const leftIn = (pgid: number, processes: () => Member[] | undefined): number | undefined => (groupAlive(pgid) ? processes()?.filter(member => member.pgid === pgid).length : 0)

/**
 * Starts dsh as the leader of its own process group, which the harness owns from that moment: `leadGroup` hands the group to
 * the teardown (a step that ends it by its handle) and to the owner file, for the sweep of a run that died, before it
 * returns, and nothing is awaited here between the spawn and the return, so no signal can land in between. The owner file
 * gets the group's id and root first, in the spawn tick, and the leader's start time after it, when the process table says
 * it within its limit: a table that is slow or hung delays nothing the owner file needs. If either cannot take the group
 * (teardown has begun, the file cannot be written) dsh is ended at once and this throws.
 */
export const startDsh = (sandbox: Sandbox, teardown: Pick<Teardown, 'add'>, recordGroup: (claim: GroupClaim) => void, hasCli: boolean, seams: DriverSeams = {}): Dsh => {
  const { psLimitMs, processes = () => liveProcesses(psLimitMs), exitLimitMs = EXIT_LIMIT_MS } = seams
  let left: number | undefined
  let forced = false
  let withdrawEnd = (): void => undefined
  const group = leadGroup(sandbox.dshBin, ['--profile', 'acp', '--patch', sandbox.patch], { cwd: sandbox.work, env: sandbox.env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] }, owned => {
    const id = runningId(owned)
    withdrawEnd = teardown.add(async () => {
      owned.end()
      await reapedWithin(owned, REAP_LIMIT_MS)
    })
    owned.child.prependOnceListener('exit', () => {
      if (!forced) left = leftIn(id, processes)
    })
    try {
      recordGroup({ pgid: id, root: sandbox.root })
      const start = processes()?.find(member => member.pid === id)?.start
      if (start !== undefined) recordGroup({ pgid: id, root: sandbox.root, start })
    } catch (error) {
      throw new Error(`dsh was ended because its process group could not be recorded: ${(error as Error).message}`, { cause: error })
    }
  })
  const { child } = group
  const pgid = runningId(group)

  const seen: Seen[] = []
  const waiters = new Set<Waiter>()
  const pending = new Map<number, Pending>()
  const titles = new Map<string, string>()
  let nextId = 0
  let sessionId: string | undefined
  let guard: ((seen: readonly Seen[]) => boolean) | undefined
  let stderr = ''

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
  void group.reaped.then(code => {
    for (const waiting of pending.values()) waiting.reject(new Error(`dsh exited (code ${code ?? 'none'}) with requests unanswered`))
    pending.clear()
    for (const waiter of [...waiters]) waiter.fail(new Error(`dsh exited (code ${code ?? 'none'}) while the harness was waiting`))
    waiters.clear()
  })
  child.once('error', error => {
    for (const waiting of pending.values()) waiting.reject(error)
    pending.clear()
  })
  child.stdin.on('error', error => {
    const failure = stdinFailure(error)
    if (failure !== undefined) push({ src: 'error', error: failure })
  })

  const untilSeen: Dsh['untilSeen'] = (test, limitMs, what, from = 0) => new Promise((resolve, reject) => {
    const early = seen.slice(from).find(test)
    if (early !== undefined) {
      resolve(early)
      return
    }
    const life = group.life()
    if (life.state === 'reaped') {
      reject(new Error(`dsh has exited (code ${life.code ?? 'none'}), so ${what} will not come`))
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
    pid: pgid,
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
    cliProcesses: () => (hasCli ? descendantsOf(processTable(), pgid).filter(row => row.comm === CLI_COMMAND).length : undefined),
    processNames: () => [...new Set(descendantsOf(processTable(), pgid).map(row => row.comm))].sort(),
    async stop() {
      if (sessionId !== undefined && group.life().state === 'running') await request('session/close', { sessionId }, CLOSE_LIMIT_MS).catch(() => undefined)
      child.stdin.end()
      await reapedWithin(group, exitLimitMs)
      forced = group.life().state === 'running'
      group.end()
      await reapedWithin(group, REAP_LIMIT_MS)
      withdrawEnd()
      const life = group.life()
      return { exitCode: life.state === 'reaped' ? life.code : null, stderr, left }
    },
  }
}
