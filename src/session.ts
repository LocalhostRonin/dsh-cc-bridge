
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { McpResult } from './tools.ts'

type Waiter = (result: McpResult) => void

type State =
  | { kind: 'open'; unwatch?: () => void }
  | { kind: 'closed' }

const ended = (): McpResult => ({
  content: [{ type: 'text', text: 'the harness ended this call' }],
  isError: true,
})

const INTERRUPT_TIMEOUT_MS = 5_000

const withTimeout = async (work: Promise<void>, ms: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<void>(resolve => {
    timer = setTimeout(resolve, ms)
    timer.unref()
  })
  try {
    await Promise.race([work.catch(() => {}), expiry])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export class UserInput implements AsyncIterable<SDKUserMessage> {
  private readonly queued: SDKUserMessage[] = []
  private waiting: ((step: IteratorResult<SDKUserMessage>) => void) | undefined
  private ended = false

  write(message: SDKUserMessage): void {
    if (this.ended) return
    if (this.waiting === undefined) {
      this.queued.push(message)
      return
    }
    const wake = this.waiting
    this.waiting = undefined
    wake({ value: message, done: false })
  }

  end(): void {
    this.ended = true
    this.queued.length = 0
    const wake = this.waiting
    this.waiting = undefined
    wake?.({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const message = this.queued.shift()
        if (message !== undefined) return Promise.resolve({ value: message, done: false })
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise(resolve => { this.waiting = resolve })
      },
      return: () => {
        this.end()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}

export class Reading {
  readonly iterator: AsyncIterator<unknown>
  private wake: (() => void) | undefined

  constructor(iterator: AsyncIterator<unknown>) {
    this.iterator = iterator
  }

  wait(pull: Promise<IteratorResult<unknown>>): Promise<IteratorResult<unknown> | undefined> {
    return new Promise((resolve, reject) => {
      this.wake = () => resolve(undefined)
      void pull.then(resolve, reject)
    })
  }

  supersede(): void {
    this.wake?.()
  }
}

export class Round {
  usage: TokenUsage | undefined
  index: number | undefined
  kind: 'text' | 'reasoning' | 'tool-call' | undefined
  call: { id: string; name: string } | undefined
  parts: string[] = []
  sawToolCall = false
  announced: string[] = []
  surfaced: StreamChunk[] = []

  surface(chunk: StreamChunk): StreamChunk {
    this.surfaced.push(chunk)
    return chunk
  }

  closeBlock(): void {
    this.parts.length = 0
    this.index = undefined
    this.kind = undefined
    this.call = undefined
  }

  restart(): void {
    this.closeBlock()
    this.surfaced = []
  }

  clear(): void {
    this.usage = undefined
    this.sawToolCall = false
    this.announced = []
    this.restart()
  }
}

export class BridgeSession {
  private state: State = { kind: 'open' }
  private gone = false
  private watched: Promise<IteratorResult<unknown>> | undefined
  private reading: Reading | undefined
  private pull: Promise<IteratorResult<unknown>> | undefined
  private readonly waiting = new Map<string, Waiter>()
  private readonly delivered = new Map<string, McpResult>()
  readonly outstanding = new Set<string>()
  readonly taken = new Set<string>()
  readonly answered = new Set<string>()
  readonly input = new UserInput()
  readonly round = new Round()

  iterator: AsyncIterator<unknown> | undefined
  interrupt: (() => Promise<void>) | undefined
  abort: (() => void) | undefined
  toolNames: (sdkName: string) => string = sdkName => sdkName

  noteAnswered(ids: Iterable<string>): void {
    for (const id of ids) this.answered.add(id)
  }

  awaitResult(toolUseId: string): Promise<McpResult> {
    if (this.state.kind === 'closed') return Promise.resolve(ended())
    this.taken.add(toolUseId)
    this.outstanding.add(toolUseId)
    const early = this.delivered.get(toolUseId)
    if (early !== undefined) {
      this.delivered.delete(toolUseId)
      this.outstanding.delete(toolUseId)
      return Promise.resolve(early)
    }
    return new Promise<McpResult>(resolve => { this.waiting.set(toolUseId, resolve) })
  }

  deliver(toolUseId: string, result: McpResult): boolean {
    const waiter = this.waiting.get(toolUseId)
    this.outstanding.delete(toolUseId)
    if (waiter === undefined) {
      this.delivered.set(toolUseId, result)
      return false
    }
    this.waiting.delete(toolUseId)
    waiter(result)
    return true
  }

  startReading(): Reading | undefined {
    if (this.iterator === undefined) return undefined
    this.watched = undefined
    this.reading?.supersede()
    this.reading = new Reading(this.iterator)
    return this.reading
  }

  holds(reading: Reading): boolean {
    return this.reading === reading
  }

  async read(reading: Reading): Promise<IteratorResult<unknown> | undefined> {
    if (!this.holds(reading) || this.state.kind === 'closed') return undefined
    this.pull ??= reading.iterator.next()
    return reading.wait(this.pull)
  }

  accept(reading: Reading): boolean {
    if (!this.holds(reading)) return false
    this.pull = undefined
    return true
  }

  get alive(): boolean {
    return !this.gone && this.state.kind === 'open'
  }

  watchParked(readerSkips: (message: unknown) => boolean): void {
    if (this.iterator === undefined) return
    const watch = this.iterator.next()
    this.pull = watch
    this.watched = watch
    const exited = (): void => { if (this.watched === watch) this.gone = true }
    watch.then(step => {
      if (step.done === true) exited()
      else if (this.watched === watch && readerSkips(step.value)) this.watchParked(readerSkips)
    }, exited)
  }

  kill(): void {
    this.gone = true
    this.abort?.()
  }

  watchCancel(signal: AbortSignal | undefined, onCancel: () => void): void {
    if (this.state.kind === 'closed' || signal === undefined) return
    this.unwatchCancel()
    if (signal.aborted) { onCancel(); return }
    signal.addEventListener('abort', onCancel, { once: true })
    this.state = { kind: 'open', unwatch: () => signal.removeEventListener('abort', onCancel) }
  }

  unwatchCancel(): void {
    if (this.state.kind !== 'open') return
    this.state.unwatch?.()
    this.state = { kind: 'open' }
  }

  async close(): Promise<void> {
    this.unwatchCancel()
    this.state = { kind: 'closed' }
    this.input.end()
    this.reading?.supersede()
    for (const [id, waiter] of this.waiting) {
      waiter(ended())
      this.waiting.delete(id)
    }
    this.waiting.clear()
    this.delivered.clear()
    this.outstanding.clear()
    const stop = this.interrupt
    const kill = this.abort
    this.interrupt = undefined
    this.abort = undefined
    this.iterator = undefined
    if (stop !== undefined) await withTimeout(stop(), INTERRUPT_TIMEOUT_MS)
    kill?.()
  }
}

export class SessionStore {
  private readonly sessions = new Map<string, BridgeSession>()
  private readonly newest = new Map<string, symbol>()
  private readonly closing = new Map<string, Promise<void>>()

  get(key: string): BridgeSession | undefined {
    return this.sessions.get(key)
  }

  claim(key: string): symbol {
    const claim = Symbol(key)
    this.newest.set(key, claim)
    return claim
  }

  redeem(key: string, claim: symbol): boolean {
    if (this.newest.get(key) !== claim) return false
    this.newest.delete(key)
    return true
  }

  open(key: string): BridgeSession {
    const session = new BridgeSession()
    this.sessions.set(key, session)
    return session
  }

  pendingClose(key: string): Promise<void> | undefined {
    return this.closing.get(key)
  }

  async drop(key: string, session?: BridgeSession): Promise<void> {
    const held = this.sessions.get(key)
    const target = session ?? held
    if (target === undefined) return
    if (held !== target) {
      await target.close()
      return
    }
    this.sessions.delete(key)
    const ending = target.close()
    this.closing.set(key, ending)
    try {
      await ending
    } finally {
      if (this.closing.get(key) === ending) this.closing.delete(key)
    }
  }

  async closeAll(): Promise<void> {
    this.newest.clear()
    await Promise.all([...this.sessions.keys()].map(key => this.drop(key)))
  }
}
