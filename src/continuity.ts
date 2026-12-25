
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Part } from './images.ts'
import type { BridgeSession } from './session.ts'
import type { McpResult } from './tools.ts'

export interface UserEntry {
  readonly role: 'user'
  readonly parts: readonly Part[]
}

export interface AssistantEntry {
  readonly role: 'assistant'
  readonly parts: readonly Part[]
}

export interface ToolEntry {
  readonly role: 'tool'
  readonly parts: readonly Part[]
  readonly id: string
  readonly result: McpResult
}

export type Entry = UserEntry | AssistantEntry | ToolEntry

export interface Seen {
  readonly role: Entry['role']
  readonly digest: string
}

const FINGERPRINT_FIELDS = ['model', 'effort', 'cwd', 'instructions', 'system', 'tools'] as const

export type Fingerprint = Readonly<Record<(typeof FINGERPRINT_FIELDS)[number], string>>

export interface FingerprintInput {
  readonly model: string
  readonly effort: string | undefined
  readonly cwd: string
  readonly instructions: readonly string[]
  readonly system: string | undefined
  readonly tools: readonly ToolSchema[]
}

export type RecordState =
  | { readonly kind: 'running' }
  | { readonly kind: 'idle' }
  | { readonly kind: 'parked'; readonly calls: readonly string[] }
  | { readonly kind: 'rewound'; readonly at: string; readonly cliSession: string }

export interface Anchor {
  readonly at: string
  readonly seen: number
}

export interface SessionRecord {
  readonly fingerprint: Fingerprint
  readonly query: BridgeSession
  cliSession: string | undefined
  readonly seen: Seen[]
  state: RecordState
  sentCalls: readonly string[]
  readonly awaitAck: Map<string, readonly Entry[]>
  reply: string | undefined
  anchor: Anchor | undefined
}

export type FreshReason =
  | 'no-record' | 'running' | 'query-gone' | 'answered-by-cli' | 'results-mismatch'
  | 'tail-empty' | 'tail-not-user' | 'no-session' | 'miss-fallback'
  | `fingerprint:${string}` | `chain-mismatch:${number}`

export interface FreshPlan {
  readonly mode: 'fresh'
  readonly reason: FreshReason
}

export interface DeliverPlan {
  readonly mode: 'deliver'
  readonly reason: 'prefix'
  readonly record: SessionRecord
  readonly results: readonly ToolEntry[]
  readonly users: readonly UserEntry[]
}

export type ResumePlan = {
  readonly mode: 'resume'
  readonly record: SessionRecord
  readonly cliSession: string
} & (
  | { readonly reason: 'prefix'; readonly users: readonly UserEntry[] }
  | { readonly reason: 'rewind'; readonly at: string; readonly entries: readonly Entry[] }
)

export type Plan = FreshPlan | DeliverPlan | ResumePlan

const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex')

const entryDigest = (entry: Entry): string => digestOf(JSON.stringify([
  entry.role,
  entry.parts.map(part => (typeof part === 'string' ? part : { image: part.mediaType, digest: part.digest })),
]))

export const fingerprintOf = (input: FingerprintInput): Fingerprint => {
  const of = (value: unknown): string => digestOf(JSON.stringify(value))
  return {
    model: of(input.model),
    effort: of(input.effort ?? null),
    cwd: of(input.cwd),
    instructions: of(input.instructions),
    system: of(input.system ?? null),
    tools: of(input.tools),
  }
}

export const seenOf = (entries: readonly Entry[]): Seen[] => entries.map(entry => ({
  role: entry.role,
  digest: entryDigest(entry),
}))

const runEnd = (seen: readonly Seen[], from: number): number => {
  let end = from + 1
  if (seen[from].role !== 'tool') return end
  while (end < seen.length && seen[end].role === 'tool') end += 1
  return end
}

const sameRun = (seen: readonly Seen[], entries: readonly Entry[], from: number, to: number): boolean =>
  to <= entries.length && isDeepStrictEqual(
    seen.slice(from, to).map(item => item.digest).sort(),
    entries.slice(from, to).map(entryDigest).sort(),
  )

export const divergence = (seen: readonly Seen[], entries: readonly Entry[]): number => {
  for (let at = 0; at < seen.length;) {
    const end = runEnd(seen, at)
    if (!sameRun(seen, entries, at, end)) return at
    at = end
  }
  return -1
}

const isToolEntry = (entry: Entry): entry is ToolEntry => entry.role === 'tool'

const isUserEntry = (entry: Entry): entry is UserEntry => entry.role === 'user'

export const fresh = (reason: FreshReason): FreshPlan => ({ mode: 'fresh', reason })

const answersExactly = (results: readonly Entry[], calls: readonly string[]): results is readonly ToolEntry[] => {
  const ids = results.filter(isToolEntry).map(entry => entry.id)
  return ids.length === results.length && ids.length === calls.length
    && new Set(ids).size === calls.length && ids.every(id => calls.includes(id))
}

const parkedPlan = (record: SessionRecord, calls: readonly string[], added: readonly Entry[]): Plan => {
  const { query } = record
  if (!query.alive) return fresh('query-gone')
  if (calls.some(id => query.answered.has(id))) return fresh('answered-by-cli')
  const results = added.slice(0, calls.length)
  const users = added.slice(calls.length)
  if (!answersExactly(results, calls) || !users.every(isUserEntry)) return fresh('results-mismatch')
  return { mode: 'deliver', reason: 'prefix', record, results, users }
}

const idlePlan = (record: SessionRecord, added: readonly Entry[]): Plan => {
  if (added.length === 0) return fresh('tail-empty')
  if (!added.every(isUserEntry)) return fresh('tail-not-user')
  if (record.cliSession === undefined) return fresh('no-session')
  return { mode: 'resume', reason: 'prefix', record, cliSession: record.cliSession, users: added }
}

export const rewound = (record: SessionRecord): SessionRecord | undefined => {
  const { anchor, cliSession } = record
  if (anchor === undefined || cliSession === undefined) return undefined
  return {
    ...record,
    seen: record.seen.slice(0, anchor.seen),
    state: { kind: 'rewound', at: anchor.at, cliSession },
    sentCalls: [],
    awaitAck: new Map(),
  }
}

const rewoundPlan = (
  record: SessionRecord, { at, cliSession }: Extract<RecordState, { kind: 'rewound' }>, added: readonly Entry[],
): Plan => added.length === 0
  ? fresh('tail-empty')
  : { mode: 'resume', reason: 'rewind', record, cliSession, at, entries: added }

export const planFor = (
  record: SessionRecord | undefined, fingerprint: Fingerprint, entries: readonly Entry[],
): Plan => {
  if (record === undefined) return fresh('no-record')
  if (record.state.kind === 'running') return fresh('running')
  const changed = FINGERPRINT_FIELDS.filter(field => record.fingerprint[field] !== fingerprint[field])
  if (changed.length > 0) return fresh(`fingerprint:${changed.join(',')}`)
  const diverged = divergence(record.seen, entries)
  if (diverged !== -1) return fresh(`chain-mismatch:${diverged}`)
  const added = entries.slice(record.seen.length)
  switch (record.state.kind) {
    case 'parked': return parkedPlan(record, record.state.calls, added)
    case 'rewound': return rewoundPlan(record, record.state, added)
    case 'idle': return idlePlan(record, added)
  }
}

export const describePlan = (plan: Plan, key: string): string =>
  `claude-bridge session: mode=${plan.mode} reason=${plan.reason}${plan.mode === 'fresh' ? '' : ` from=${plan.record.seen.length}`} session=${key.slice(-8)}`

const fieldsOf = (message: unknown): Record<string, unknown> =>
  typeof message === 'object' && message !== null ? message as Record<string, unknown> : {}

export const cleanResult = (message: unknown): boolean => {
  const result = fieldsOf(message)
  return result['type'] === 'result' && result['subtype'] === 'success'
    && result['is_error'] === false && result['terminal_reason'] === 'completed'
}

export const initSession = (message: unknown): string | undefined => {
  const init = fieldsOf(message)
  const id = init['session_id']
  return init['type'] === 'system' && init['subtype'] === 'init' && typeof id === 'string' && id !== '' ? id : undefined
}

export const replayedUuid = (message: unknown): string | undefined => {
  const echo = fieldsOf(message)
  const uuid = echo['uuid']
  return echo['type'] === 'user' && echo['isReplay'] === true && typeof uuid === 'string' ? uuid : undefined
}

export const replyUuid = (message: unknown): string | undefined => {
  const reply = fieldsOf(message)
  const uuid = reply['uuid']
  return reply['type'] === 'assistant' && typeof uuid === 'string' ? uuid : undefined
}

export const answeredCalls = (message: unknown): string[] => {
  const user = fieldsOf(message)
  if (user['type'] !== 'user') return []
  const content = fieldsOf(user['message'])['content']
  if (!Array.isArray(content)) return []
  return content.flatMap((block: unknown) => {
    const { type, tool_use_id: id } = fieldsOf(block)
    return type === 'tool_result' && typeof id === 'string' ? [id] : []
  })
}

const NOT_FOUND = /No conversation found with session ID|No message found with message\.uuid of:/

export const isResumeMiss = (message: unknown): boolean => {
  const result = fieldsOf(message)
  if (result['type'] !== 'result' || result['subtype'] !== 'error_during_execution' || result['is_error'] !== true) return false
  const { errors } = result
  return Array.isArray(errors) && errors.some(error => typeof error === 'string' && NOT_FOUND.test(error))
}

export class ResumeMiss extends Error {
  constructor() {
    super('the CLI has no session to resume')
    this.name = 'ResumeMiss'
  }
}
