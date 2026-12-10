/**
 * Everything the harness learns from outside enters here, once, as a typed value: the bridge's decision line, the
 * observer plugin's lines, ACP messages, and the CLI's own transcript. Nothing downstream re-reads text. A shape a
 * parser does not know is a ParseError, never a skip.
 */

export type Mode = 'fresh' | 'resume' | 'deliver'

export interface Decision {
  readonly mode: Mode
  readonly reason: string
  readonly from: number | undefined
  /** The last eight characters of dsh's session id. */
  readonly session: string
}

export interface ParseError {
  readonly source: 'bridge-log' | 'observer' | 'acp' | 'transcript'
  readonly why: string
}

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ParseError }

const ok = <T>(value: T): Parsed<T> => ({ ok: true, value })
const bad = (source: ParseError['source'], why: string): Parsed<never> => ({ ok: false, error: { source, why } })

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const stringOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

const quoted = (text: string): string => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}...` : text)

const jsonOf = (line: string): unknown => {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

export const DECISION_PREFIX = 'claude-bridge session: '

const DECISION_LINE = /^claude-bridge session: mode=(fresh|resume|deliver) reason=(\S+?)(?: from=(\d+))? session=(\w{8})$/

/** The line `describePlan` prints in src/continuity.ts. `from` is there for resume and deliver and absent for fresh. */
export const parseDecisionLine = (line: string): Parsed<Decision> => {
  const found = DECISION_LINE.exec(line)
  if (found === null) return bad('bridge-log', `not a session decision line: ${quoted(line)}`)
  const [, mode, reason, , session] = found
  const from = found[3] as string | undefined
  if ((mode === 'fresh') !== (from === undefined)) return bad('bridge-log', `a ${mode} decision ${from === undefined ? 'lacks' : 'carries'} from=: ${quoted(line)}`)
  return ok({ mode: mode as Mode, reason, from: from === undefined ? undefined : Number(from), session })
}

/** What the observer plugin inside dsh writes to the extra pipe, one JSON object per line. */
export type ObserverEvent =
  | { readonly t: 'observer-up' }
  | { readonly t: 'log'; readonly level: string; readonly logger: string; readonly text: string }
  | { readonly t: 'chunk'; readonly attempt: string; readonly kind: string }
  | { readonly t: 'frame'; readonly frame: string; readonly attempt: string; readonly outcome: string | undefined }

export const parseObserverLine = (line: string): Parsed<ObserverEvent> => {
  const event = objectOf(jsonOf(line))
  const t = stringOf(event?.['t'])
  if (event === undefined || t === undefined) return bad('observer', `not an observer event: ${quoted(line)}`)
  const attempt = stringOf(event['attempt'])
  switch (t) {
    case 'observer-up':
      return ok({ t })
    case 'log': {
      const [level, logger, text] = [stringOf(event['level']), stringOf(event['logger']), stringOf(event['text'])]
      return level === undefined || logger === undefined || text === undefined ? bad('observer', `a log event lacks level, logger or text: ${quoted(line)}`) : ok({ t, level, logger, text })
    }
    case 'chunk': {
      const kind = stringOf(event['kind'])
      return attempt === undefined || kind === undefined ? bad('observer', `a chunk event lacks attempt or kind: ${quoted(line)}`) : ok({ t, attempt, kind })
    }
    case 'frame': {
      const frame = stringOf(event['frame'])
      return attempt === undefined || frame === undefined ? bad('observer', `a frame event lacks attempt or frame: ${quoted(line)}`) : ok({ t, frame, attempt, outcome: stringOf(event['outcome']) })
    }
    default:
      return bad('observer', `an observer event of unknown type ${quoted(t)}`)
  }
}

export type AcpUpdate =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'tool-call'; readonly id: string; readonly title: string }
  | { readonly kind: 'tool-update'; readonly id: string; readonly status: string }
  | { readonly kind: 'other'; readonly name: string }

export type AcpMessage =
  | { readonly kind: 'response'; readonly id: number; readonly result: unknown }
  | { readonly kind: 'failure'; readonly id: number; readonly message: string }
  | { readonly kind: 'update'; readonly update: AcpUpdate }
  | { readonly kind: 'request'; readonly id: number | string; readonly method: string; readonly toolCallId: string | undefined }

const updateOf = (update: Record<string, unknown>): Parsed<AcpUpdate> => {
  const name = stringOf(update['sessionUpdate'])
  if (name === undefined) return bad('acp', 'a session update without sessionUpdate')
  switch (name) {
    case 'agent_message_chunk': {
      const text = stringOf(objectOf(update['content'])?.['text'])
      return ok(text === undefined ? { kind: 'other', name } : { kind: 'message', text })
    }
    case 'tool_call': {
      const [id, title] = [stringOf(update['toolCallId']), stringOf(update['title'])]
      return id === undefined || title === undefined ? bad('acp', 'a tool_call update lacks toolCallId or title') : ok({ kind: 'tool-call', id, title })
    }
    case 'tool_call_update': {
      const [id, status] = [stringOf(update['toolCallId']), stringOf(update['status'])]
      return id === undefined || status === undefined ? bad('acp', 'a tool_call_update lacks toolCallId or status') : ok({ kind: 'tool-update', id, status })
    }
    default:
      return ok({ kind: 'other', name })
  }
}

export const parseAcpLine = (line: string): Parsed<AcpMessage> => {
  const message = objectOf(jsonOf(line))
  if (message === undefined || message['jsonrpc'] !== '2.0') return bad('acp', `not a JSON-RPC 2.0 message: ${quoted(line)}`)
  const id = message['id']
  const method = stringOf(message['method'])
  if (method === undefined) {
    if (typeof id !== 'number') return bad('acp', `a response without a numeric id: ${quoted(line)}`)
    const error = objectOf(message['error'])
    return error === undefined ? ok({ kind: 'response', id, result: message['result'] }) : ok({ kind: 'failure', id, message: stringOf(error['message']) ?? 'no message' })
  }
  const params = objectOf(message['params'])
  if (id === undefined) {
    if (method !== 'session/update') return ok({ kind: 'update', update: { kind: 'other', name: method } })
    const update = objectOf(params?.['update'])
    if (update === undefined) return bad('acp', 'a session/update without an update')
    const parsed = updateOf(update)
    return parsed.ok ? ok({ kind: 'update', update: parsed.value }) : parsed
  }
  if (typeof id !== 'number' && typeof id !== 'string') return bad('acp', `a request with an id that is neither number nor string: ${quoted(line)}`)
  return ok({ kind: 'request', id, method, toolCallId: stringOf(objectOf(params?.['toolCall'])?.['toolCallId']) })
}

export interface ModelOptions {
  readonly provider: string
  readonly model: string
  /** Every `provider/model` the session offers. */
  readonly offered: readonly string[]
}

const modelValue = (value: unknown): { provider: string; model: string } | undefined => {
  const text = stringOf(value)
  const pair: unknown = text === undefined ? undefined : jsonOf(text)
  if (!Array.isArray(pair) || pair.length !== 2 || pair.some(item => typeof item !== 'string')) return undefined
  return { provider: pair[0] as string, model: pair[1] as string }
}

/** The `model` select of a `session/new` result: its current value and every option. */
export const parseModelOptions = (result: unknown): Parsed<ModelOptions> => {
  const options = objectOf(result)?.['configOptions']
  const select = Array.isArray(options) ? options.map(objectOf).find(option => option?.['id'] === 'model') : undefined
  const current = modelValue(select?.['currentValue'])
  if (select === undefined || current === undefined) return bad('acp', 'session/new has no model option with a [provider, model] current value')
  const groups = Array.isArray(select['options']) ? select['options'] : []
  const offered = groups.flatMap((group: unknown): string[] => {
    const inner = objectOf(group)?.['options']
    return Array.isArray(inner) ? inner.flatMap((item: unknown) => {
      const value = modelValue(objectOf(item)?.['value'])
      return value === undefined ? [] : [`${value.provider}/${value.model}`]
    }) : []
  })
  return ok({ ...current, offered })
}

/** One CLI session, as its own transcript records it. Only what the checks need is kept; account fields never leave the parser. */
export interface CcSession {
  /** The transcript's file name: the CLI's session id. */
  readonly id: string
  /** The text of every user entry that carries prompt text, in file order. */
  readonly prompts: readonly string[]
  /** Model by request id, for every assistant entry that has one. */
  readonly requests: ReadonlyMap<string, string>
  readonly models: ReadonlySet<string>
  readonly toolUses: readonly string[]
  readonly toolResults: readonly string[]
  /** False when an assistant entry comes before the first user entry. */
  readonly startsWithUser: boolean
  /** True when the last line was cut off, as a killed CLI leaves it. */
  readonly truncatedTail: boolean
}

const contentBlocks = (content: unknown): Record<string, unknown>[] | undefined => {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content.map(block => objectOf(block) ?? {}) : undefined
}

export const parseTranscript = (id: string, text: string): Parsed<CcSession> => {
  const lines = text.split('\n').filter(line => line.trim() !== '')
  const prompts: string[] = []
  const requests = new Map<string, string>()
  const models = new Set<string>()
  const toolUses: string[] = []
  const toolResults: string[] = []
  let startsWithUser = true
  let seenUser = false
  let truncatedTail = false
  for (const [index, line] of lines.entries()) {
    const entry = objectOf(jsonOf(line))
    if (entry === undefined) {
      if (index === lines.length - 1) {
        truncatedTail = true
        continue
      }
      return bad('transcript', `${id}: line ${index + 1} is not a JSON object`)
    }
    const type = stringOf(entry['type'])
    if (type !== 'user' && type !== 'assistant') continue
    const message = objectOf(entry['message'])
    const blocks = contentBlocks(message?.['content'])
    if (message === undefined || blocks === undefined) return bad('transcript', `${id}: line ${index + 1}, a ${type} entry without message content`)
    if (type === 'user') {
      seenUser = true
      for (const block of blocks) {
        const blockType = stringOf(block['type'])
        if (blockType === 'text' && typeof block['text'] === 'string') prompts.push(block['text'])
        if (blockType === 'tool_result') {
          const useId = stringOf(block['tool_use_id'])
          if (useId === undefined) return bad('transcript', `${id}: line ${index + 1}, a tool_result without tool_use_id`)
          toolResults.push(useId)
        }
      }
    } else {
      if (!seenUser) startsWithUser = false
      const model = stringOf(message['model'])
      const requestId = stringOf(entry['requestId'])
      if (model === undefined) return bad('transcript', `${id}: line ${index + 1}, an assistant entry without a model`)
      models.add(model)
      if (requestId !== undefined) requests.set(requestId, model)
      for (const block of blocks) {
        if (block['type'] !== 'tool_use') continue
        const useId = stringOf(block['id'])
        if (useId === undefined) return bad('transcript', `${id}: line ${index + 1}, a tool_use without an id`)
        toolUses.push(useId)
      }
    }
  }
  return ok({ id, prompts, requests, models, toolUses, toolResults, startsWithUser, truncatedTail })
}
