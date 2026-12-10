/**
 * Plays the scenario through a driver and turns what came back into the typed trace the invariants read: each step's
 * slice of the event log becomes a StepTrace, and the CLI's own transcripts become the CC evidence. The request budget is
 * enforced here: before a step, as each request of a step is seen, and after it.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseDecisionLine, parseTranscript } from './events.ts'
import type { CcSession, Decision, ParseError } from './events.ts'
import type { Dsh, Seen } from './acp.ts'
import type { StepTrace } from './invariants.ts'
import { requestsOf } from './scenario.ts'
import type { Scenario, Step } from './scenario.ts'
import { ownTranscriptDir } from './sandbox.ts'

const REQUEST_LIMIT_MS = 120_000
const STEP_SLACK_MS = 30_000
const SETTLE_LIMIT_MS = 5_000
const CLI_GONE_LIMIT_MS = 10_000
const CLI_POLL_MS = 100

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

export interface Slice {
  readonly decisions: Decision[]
  readonly parseErrors: ParseError[]
  readonly bridgeLogs: string[]
  /** Warnings and errors from anything else in dsh; reported, not judged. */
  readonly otherLogs: string[]
  readonly attempts: number
  /** Attempts that have ended. */
  readonly ends: number
  readonly textDeltas: number
  readonly toolCalls: { id: string; title: string }[]
  readonly toolDone: { id: string; status: string }[]
  readonly toolOrder: ('call' | 'done')[]
  readonly reply: string
}

/** Reads one stretch of the event log. A bridge line that is not a decision is a parse error, never skipped. */
export const sliceOf = (seen: readonly Seen[]): Slice => {
  const slice: Slice = { decisions: [], parseErrors: [], bridgeLogs: [], otherLogs: [], attempts: 0, ends: 0, textDeltas: 0, toolCalls: [], toolDone: [], toolOrder: [], reply: '' }
  let attempts = 0
  let ends = 0
  let textDeltas = 0
  let reply = ''
  for (const item of seen) {
    if (item.src === 'error') {
      slice.parseErrors.push(item.error)
    } else if (item.src === 'obs') {
      const { event } = item
      if (event.t === 'frame' && event.frame === 'start') attempts += 1
      if (event.t === 'frame' && event.frame === 'end') ends += 1
      if (event.t === 'chunk' && event.kind === 'text-delta') textDeltas += 1
      if (event.t !== 'log') continue
      if (!event.text.includes('claude-bridge')) {
        if (event.level === 'warn' || event.level === 'error') slice.otherLogs.push(`${event.logger}: ${event.text}`)
      } else if (event.level === 'warn' || event.level === 'error') {
        slice.bridgeLogs.push(event.text)
      } else {
        const decision = parseDecisionLine(event.text)
        if (decision.ok) slice.decisions.push(decision.value)
        else slice.parseErrors.push(decision.error)
      }
    } else if (item.message.kind === 'update') {
      const { update } = item.message
      if (update.kind === 'message') reply += update.text
      if (update.kind === 'tool-call') {
        slice.toolCalls.push({ id: update.id, title: update.title })
        slice.toolOrder.push('call')
      }
      if (update.kind === 'tool-update' && (update.status === 'completed' || update.status === 'failed')) {
        slice.toolDone.push({ id: update.id, status: update.status })
        slice.toolOrder.push('done')
      }
    }
  }
  return { ...slice, attempts, ends, textDeltas, reply }
}

export interface Measured {
  readonly stopReason: string | undefined
  readonly deltasAtCancel: number | undefined
  readonly holdersAtCancel: number | undefined
  readonly holdersAfter: number | undefined
  readonly processesAtCancel: readonly string[] | undefined
}

export const stepTraceOf = (index: number, slice: Slice, measured: Measured): StepTrace => ({
  index, ...measured, reply: slice.reply, decisions: slice.decisions, attempts: slice.attempts, textDeltas: slice.textDeltas,
  toolCalls: slice.toolCalls, toolDone: slice.toolDone, toolOrder: slice.toolOrder,
})

const waitUntilNoCli = async (dsh: Dsh): Promise<number | undefined> => {
  const deadline = Date.now() + CLI_GONE_LIMIT_MS
  let count = dsh.cliProcesses()
  while (count !== undefined && count > 0 && Date.now() < deadline) {
    await sleep(CLI_POLL_MS)
    count = dsh.cliProcesses()
  }
  return count
}

/** Tool rounds in a lifecycle: a run of `call` updates is one round. */
const roundsOf = (order: readonly ('call' | 'done')[]): number => order.filter((kind, index) => kind === 'call' && order[index - 1] !== 'call').length

/** The requests a step has made or is bound to make: the attempts started, and one more after every tool round it has announced. */
const requestsSoFar = (slice: Slice): number => Math.max(slice.attempts, roundsOf(slice.toolOrder) + 1)

/**
 * Waits until the observer's pipe has caught up with ACP. The two pipes are read independently, so a step's last
 * attempt can still be in flight on fd 3 when its answer has arrived on stdout. The answer says how many attempts there were
 * (one more than its tool rounds), and the wait is for that many ended attempts and decision lines: an event, not a time.
 */
const settleStep = async (dsh: Dsh, from: number): Promise<void> => {
  const caughtUp = (): boolean => {
    const slice = sliceOf(dsh.seen.slice(from))
    const expected = roundsOf(slice.toolOrder) + 1
    return slice.ends >= expected && slice.decisions.length >= expected
  }
  if (caughtUp()) return
  try {
    await dsh.untilSeen(caughtUp, SETTLE_LIMIT_MS, 'the observer to report every attempt of the step', from)
  } catch {
    // an attempt that never reported is the finding: DECISIONS_FOLLOW_RULE reports the counts
  }
}

interface StepRun {
  readonly trace: StepTrace
  /** Whether the step had to be cancelled because it was about to make a request past the budget. */
  readonly overBudget: boolean
}

/**
 * Runs one step. `remaining` is what is left of the request budget: the moment the step has made, or announced a tool round that
 * makes, a request beyond it, the driver cancels the prompt, so a model that loops tool rounds is cut off at the request boundary
 * and not at the step's time limit.
 */
const runStep = async (dsh: Dsh, step: Step, index: number, remaining: number): Promise<StepRun> => {
  const from = dsh.seen.length
  const limit = requestsOf(step) * REQUEST_LIMIT_MS + STEP_SLACK_MS
  let overBudget = false
  const answered = dsh.prompt(step.prompt, limit, seen => {
    overBudget = requestsSoFar(sliceOf(seen.slice(from))) > remaining
    return overBudget
  })
  let deltasAtCancel: number | undefined
  let holdersAtCancel: number | undefined
  let processesAtCancel: string[] | undefined
  if (step.kind === 'cancel') {
    const finished = answered.then(() => 'finished', () => 'finished')
    const armed = dsh.untilSeen(item => item.src === 'obs' && item.event.t === 'chunk' && item.event.kind === 'text-delta' && sliceOf(dsh.seen.slice(from)).textDeltas >= step.afterTextDeltas, limit, `${step.afterTextDeltas} text deltas`, from)
      .then(() => 'armed', () => 'late')
    if (await Promise.race([finished, armed]) === 'armed') {
      deltasAtCancel = sliceOf(dsh.seen.slice(from)).textDeltas
      holdersAtCancel = dsh.cliProcesses()
      processesAtCancel = dsh.processNames()
      dsh.cancel()
    }
  }
  const stopReason = await answered
  await settleStep(dsh, from)
  const holdersAfter = await waitUntilNoCli(dsh)
  const trace = stepTraceOf(index, sliceOf(dsh.seen.slice(from)), { stopReason, deltasAtCancel, holdersAtCancel, holdersAfter, processesAtCancel })
  return { trace, overBudget }
}

export interface Played {
  readonly steps: StepTrace[]
  readonly stoppedBecause: string | undefined
  /** Set when a step made, or was cut off before it made, a request past the cap: a failure, where a step never started for lack of budget is only unfinished. */
  readonly budgetExceeded: string | undefined
}

/** Runs the steps in order. A step that would take the run past the cap is not started; a step that goes past it is cancelled; a step that fails ends the run, and the reason is kept. */
export const play = async (dsh: Dsh, scenario: Scenario, cap: number): Promise<Played> => {
  const steps: StepTrace[] = []
  let used = 0
  for (const [position, step] of scenario.steps.entries()) {
    if (used + requestsOf(step) > cap) return { steps, stoppedBecause: `budget: step ${position + 1} needs ${requestsOf(step)} more requests and ${used} of ${cap} are used`, budgetExceeded: undefined }
    try {
      const { trace, overBudget } = await runStep(dsh, step, position + 1, cap - used)
      steps.push(trace)
      used += trace.attempts
      if (overBudget || used > cap) {
        const reason = `budget exceeded: step ${position + 1} went past the cap of ${cap} requests (${used} made${overBudget ? ', the prompt was cancelled' : ''})`
        return { steps, stoppedBecause: reason, budgetExceeded: reason }
      }
    } catch (error) {
      return { steps, stoppedBecause: `step ${position + 1}: ${(error as Error).message}`, budgetExceeded: undefined }
    }
  }
  return { steps, stoppedBecause: undefined, budgetExceeded: undefined }
}

export interface Evidence {
  readonly sessions: CcSession[]
  readonly errors: ParseError[]
  /** Whether this run's transcript directory was found. */
  readonly found: boolean
}

/** Reads this run's own CLI transcripts, after dsh has gone. Nothing outside the sandbox's own directory is opened. */
export const readEvidence = (projects: string, work: string): Evidence => {
  const dir = ownTranscriptDir(projects, work)
  if (dir === undefined) return { sessions: [], errors: [], found: false }
  const sessions: CcSession[] = []
  const errors: ParseError[] = []
  for (const file of readdirSync(dir).filter(name => name.endsWith('.jsonl')).toSorted()) {
    const parsed = parseTranscript(file.slice(0, -'.jsonl'.length), readFileSync(join(dir, file), 'utf8'))
    if (parsed.ok) sessions.push(parsed.value)
    else errors.push(parsed.error)
  }
  return { sessions, errors, found: true }
}
