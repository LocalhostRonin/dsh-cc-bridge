/**
 * The checks, as pure functions over a typed trace. The names are the invariants of
 * specs/session-continuity/session.qnt where one exists; the rest (marked live) are what only a real dsh and CLI can show.
 * A finding is `fail` when the bridge or the run broke an invariant, and `inconclusive` when the model did not do what the
 * step needs, so the invariant was not exercised.
 */

import { describeExpected, expectedDecisions } from './rule.ts'
import type { Outcome } from './rule.ts'
import type { CcSession, Decision, ParseError } from './events.ts'
import { CHECK_IDS, MODEL, PROVIDER, REQUEST_CAP } from './scenario.ts'
import type { CheckId, Scenario, Step } from './scenario.ts'

export type Verdict = 'pass' | 'fail' | 'inconclusive'

export interface Finding {
  readonly check: CheckId
  readonly invariant: string
  readonly verdict: 'fail' | 'inconclusive'
  readonly step: number | undefined
  readonly expected: string
  readonly observed: string
}

export interface StepTrace {
  /** 1-based index into the scenario's steps. */
  readonly index: number
  readonly stopReason: string | undefined
  readonly reply: string
  readonly decisions: readonly Decision[]
  /** The assistant attempts dsh started: one per `stream()` call, so one per request. */
  readonly attempts: number
  readonly textDeltas: number
  readonly toolCalls: readonly { readonly id: string; readonly title: string }[]
  readonly toolDone: readonly { readonly id: string; readonly status: string }[]
  /** Tool lifecycle updates in arrival order: two `call` before any `done` is a parallel round. */
  readonly toolOrder: readonly ('call' | 'done')[]
  readonly deltasAtCancel: number | undefined
  /** CLI processes under dsh at the moment of the cancel, and after the step had settled; undefined when they cannot be told. */
  readonly holdersAtCancel: number | undefined
  readonly holdersAfter: number | undefined
  /** The command names in dsh's process tree at the cancel, so a CLI the harness did not recognise can be seen in the report. */
  readonly processesAtCancel?: readonly string[]
}

export interface Trace {
  readonly live: boolean
  readonly loaded: { readonly provider: string; readonly model: string; readonly offered: readonly string[] } | undefined
  readonly steps: readonly StepTrace[]
  readonly stoppedBecause: string | undefined
  /** Set when the run had to cut a step off at the request cap. */
  readonly budgetExceeded: string | undefined
  readonly parseErrors: readonly ParseError[]
  /** Warnings and errors the bridge itself logged. */
  readonly bridgeLogs: readonly string[]
  /** Undefined when there is no CLI to read: the driver check. */
  readonly sessions: readonly CcSession[] | undefined
}

const SHORT = 8

const short = (id: string | undefined): string => (id === undefined ? 'none' : id.slice(0, SHORT))

const finding = (check: CheckId, invariant: string, step: number | undefined, expected: string, observed: string, verdict: Finding['verdict'] = 'fail'): Finding =>
  ({ check, invariant, verdict, step, expected, observed })

const stepOf = (scenario: Scenario, trace: StepTrace): Step => scenario.steps[trace.index - 1]

const decided = (decision: Decision): string => `${decision.mode}/${decision.reason}`

/** How each call of a step ended, from outside the bridge: a call before the last handed out tool calls. */
export const callEnds = (step: StepTrace): Outcome[] =>
  Array.from({ length: step.attempts }, (_, call): Outcome =>
    call < step.attempts - 1 ? 'tool-calls' : step.stopReason === 'cancelled' ? 'aborted' : 'clean-end')

/** Only a live run loads the bridge; the driver check loads a stub, and the stub is not under test. */
export const LOADED = (trace: Trace): Finding[] => {
  const { loaded } = trace
  if (!trace.live) return []
  const expected = `${PROVIDER}/${MODEL} current and offered`
  if (loaded === undefined) return [finding('load', 'LOADED (live)', undefined, expected, 'no session/new result')]
  const observed = `${loaded.provider}/${loaded.model}, offered ${loaded.offered.length}`
  return loaded.provider === PROVIDER && loaded.model === MODEL && loaded.offered.includes(`${PROVIDER}/${MODEL}`)
    ? [] : [finding('load', 'LOADED (live)', undefined, expected, observed)]
}

/** The decisions the rule expects for each step, given how every call before it ended. */
export const expectedPerStep = (steps: readonly StepTrace[]): string[][] => {
  let previous: Outcome = 'none'
  return steps.map(step => {
    const ends = callEnds(step)
    const expected = expectedDecisions(previous, ends).map(describeExpected)
    previous = ends.at(-1) ?? previous
    return expected
  })
}

/** The decisions of every step equal the rule's. SEEN_MATCHES / RECORD_EXACT as seen from the log. */
export const DECISIONS_FOLLOW_RULE = (scenario: Scenario, trace: Trace): Finding[] => {
  const expected = expectedPerStep(trace.steps)
  return trace.steps.flatMap((step, position) => {
    const observed = step.decisions.map(decided)
    return expected[position].join(', ') === observed.join(', ') ? []
      : [finding(stepOf(scenario, step).check, 'SEEN_MATCHES', step.index, expected[position].join(', ') || 'none', observed.join(', ') || 'none')]
  })
}

export const NO_SEND_AFTER_OUTPUT_ON_FALLBACK = (scenario: Scenario, trace: Trace): Finding[] =>
  trace.steps.flatMap(step => step.decisions.filter(decision => decision.reason === 'miss-fallback')
    .map(decision => finding(stepOf(scenario, step).check, 'NO_SEND_AFTER_OUTPUT_ON_FALLBACK', step.index, 'no miss-fallback', decided(decision))))

/** Stop reasons and replies: a step that ended another way than it was built to, and a reply that lacks what the bridge had to carry. */
export const STEP_ENDS_AS_BUILT = (scenario: Scenario, trace: Trace): Finding[] => trace.steps.flatMap(step => {
  const built = stepOf(scenario, step)
  const check = built.check
  if (built.kind === 'cancel') {
    if (step.stopReason === 'cancelled') return []
    return [step.stopReason === 'end_turn' || step.deltasAtCancel === undefined
      ? finding(check, 'ABORT_REACHES_CLI (live)', step.index, 'the reply still streaming when the cancel went out', `the turn ended ${step.stopReason ?? 'without a stop reason'} first`, 'inconclusive')
      : finding(check, 'ABORT_REACHES_CLI (live)', step.index, 'stopReason cancelled', step.stopReason ?? 'none')]
  }
  const out: Finding[] = step.stopReason === 'end_turn' ? [] : [finding(check, 'STEP_ENDS (live)', step.index, 'stopReason end_turn', step.stopReason ?? 'none')]
  if (trace.live && built.expect !== undefined && !step.reply.includes(built.expect)) {
    out.push(finding(check, 'REPLY_CARRIES_DATA (live)', step.index, `a reply containing ${built.expect}`, `reply of ${step.reply.length} characters without it`))
  }
  return out
})

/** A tool step needs the model to call the read tool the way the step says; when it did not, the invariant was not exercised. */
export const TOOL_STEPS_EXERCISE = (scenario: Scenario, trace: Trace): Finding[] => trace.steps.flatMap(step => {
  const built = stepOf(scenario, step)
  if (built.kind !== 'tool-round' && built.kind !== 'parallel-tools') return []
  const wanted = built.files.length
  const titles = step.toolCalls.map(call => call.title)
  if (titles.length !== wanted || titles.some(title => title !== 'read')) {
    return [finding(built.check, 'TOOLS_CALLED (live)', step.index, `${wanted} read call${wanted === 1 ? '' : 's'}`, titles.join(', ') || 'no tool call', 'inconclusive')]
  }
  if (built.kind === 'parallel-tools' && !(step.toolOrder[0] === 'call' && step.toolOrder[1] === 'call')) {
    return [finding(built.check, 'PARALLEL_ROUND (live)', step.index, 'both read calls in one round', `lifecycle ${step.toolOrder.join(' ')}`, 'inconclusive')]
  }
  return []
})

export const NO_LOST_RESULT = (scenario: Scenario, trace: Trace): Finding[] => trace.steps.flatMap(step => {
  const check = stepOf(scenario, step).check
  const done = new Map(step.toolDone.map(update => [update.id, update.status]))
  const lost = step.toolCalls.filter(call => done.get(call.id) !== 'completed')
  return lost.length === 0 ? [] : [finding(check, 'NO_LOST_RESULT', step.index, 'every tool call completed', lost.map(call => `${call.id}: ${done.get(call.id) ?? 'no update'}`).join(', '))]
})

const userBlocks = (prompt: string): string[] => [...prompt.matchAll(/<user>\n([\s\S]*?)\n<\/user>/g)].map(found => found[1])

/** How many times the nonce is in the user messages the CLI session was sent. The replies are not counted: a model may echo it. */
const nonceCount = (session: CcSession, nonce: string): number =>
  session.prompts.flatMap(userBlocks).reduce((sum, block) => sum + block.split(nonce).length - 1, 0)

const nonceIndexes = (scenario: Scenario, session: CcSession): number[] =>
  scenario.steps.flatMap((step, index) => (nonceCount(session, step.nonce) > 0 ? [index + 1] : []))

/** The CLI session that served a step: the earliest one that holds its nonce. Later sessions only replay it, and so reach further along the scenario. */
export const servingSession = (scenario: Scenario, sessions: readonly CcSession[], index: number): CcSession | undefined => {
  const holders = sessions.filter(session => nonceCount(session, scenario.steps[index - 1].nonce) > 0)
  const reach = (session: CcSession): number => Math.max(...nonceIndexes(scenario, session))
  return holders.toSorted((a, b) => reach(a) - reach(b))[0]
}

/** One CLI session per segment of the conversation (a segment ends at a cancel), and a new one after it. */
export const ONE_SESSION_PER_SEGMENT = (scenario: Scenario, trace: Trace): Finding[] => {
  const { sessions } = trace
  if (sessions === undefined) return []
  const found: Finding[] = []
  let opened: { readonly session: CcSession; readonly step: number } | undefined
  let cancelled: CcSession | undefined
  for (const step of trace.steps) {
    const built = stepOf(scenario, step)
    const session = servingSession(scenario, sessions, step.index)
    if (session === undefined) {
      found.push(finding(built.check, 'ONE_SESSION (live)', step.index, 'the prompt in one CLI session', 'in none of the CLI sessions'))
      continue
    }
    if (opened === undefined) {
      opened = { session, step: step.index }
      if (cancelled?.id === session.id) found.push(finding(built.check, 'ABORT_STARTS_FRESH (live)', step.index, `a new CLI session, not ${short(cancelled.id)}`, short(session.id)))
    } else if (opened.session.id !== session.id) {
      found.push(finding(built.check, 'ONE_SESSION (live)', step.index, `the session of step ${opened.step}, ${short(opened.session.id)}`, short(session.id)))
    }
    if (built.kind === 'cancel') {
      cancelled = opened.session
      opened = undefined
    }
  }
  return found
}

export const SEEN_ONCE = (scenario: Scenario, trace: Trace): Finding[] => {
  const { sessions } = trace
  if (sessions === undefined) return []
  const found: Finding[] = []
  const reached = new Map<string, number>()
  for (const step of trace.steps) {
    const session = servingSession(scenario, sessions, step.index)
    if (session !== undefined) reached.set(session.id, Math.max(reached.get(session.id) ?? 0, step.index))
  }
  for (const session of sessions) {
    const last = reached.get(session.id)
    const counts = scenario.steps.map(step => nonceCount(session, step.nonce))
    const expected = counts.map((_, index) => (last !== undefined && index < last ? 1 : 0))
    if (counts.join() !== expected.join()) {
      const check = last === undefined ? 'ambient' : stepOf(scenario, trace.steps.find(step => step.index === last) ?? trace.steps[0]).check
      found.push(finding(check, 'SEEN_MATCHES', last, `session ${short(session.id)}: each prompt once, up to step ${last ?? 0}: ${expected.join(' ')}`, counts.join(' ')))
    }
  }
  return found
}

export const NO_LOST_RESULT_IN_CLI = (trace: Trace): Finding[] => {
  const { sessions } = trace
  if (sessions === undefined) return []
  const found: Finding[] = sessions.flatMap(session => {
    const lost = session.toolUses.filter(id => !session.toolResults.includes(id))
    return lost.length === 0 ? [] : [finding('ambient', 'NO_LOST_RESULT', undefined, `a tool_result for every tool_use in ${short(session.id)}`, `${lost.length} without`)]
  })
  const made = sessions.reduce((sum, session) => sum + session.toolUses.length, 0)
  const asked = trace.steps.reduce((sum, step) => sum + step.toolCalls.length, 0)
  if (made !== asked) found.push(finding('ambient', 'NO_LOST_RESULT', undefined, `${asked} tool_use entries, one per tool call dsh saw`, String(made)))
  return found
}

export const ONE_HOLDER = (scenario: Scenario, trace: Trace): Finding[] => trace.steps.flatMap(step => {
  const check = stepOf(scenario, step).check
  const found: Finding[] = []
  if (step.holdersAfter !== undefined && step.holdersAfter !== 0) {
    found.push(finding(check, 'ONE_HOLDER', step.index, 'no CLI process left after the step', String(step.holdersAfter)))
  }
  if (step.holdersAtCancel !== undefined && step.holdersAtCancel > 1) {
    found.push(finding(check, 'ONE_HOLDER', step.index, 'at most one CLI process holds the session', String(step.holdersAtCancel)))
  }
  if (stepOf(scenario, step).kind === 'cancel' && step.holdersAtCancel === 0) {
    found.push(finding(check, 'ONE_HOLDER', step.index, 'a CLI process to cancel', 'none found, so the cancel proved nothing about the child', 'inconclusive'))
  }
  return found
})

/** Every request the CLI made is one dsh asked for: none without a user entry before it, none more than dsh's attempts, at most one fewer per cancelled attempt. */
export const NO_STRAY_TURN = (trace: Trace): Finding[] => {
  const { sessions } = trace
  if (sessions === undefined) return []
  const found = sessions.filter(session => !session.startsWithUser)
    .map(session => finding('ambient', 'NO_STRAY_TURN', undefined, `a user entry before any assistant entry in ${short(session.id)}`, 'an assistant entry first'))
  const attempts = trace.steps.reduce((sum, step) => sum + step.attempts, 0)
  const cancelled = trace.steps.filter(step => step.stopReason === 'cancelled').length
  const requests = new Set(sessions.flatMap(session => [...session.requests.keys()])).size
  if (requests > attempts || requests < attempts - cancelled) {
    found.push(finding('ambient', 'NO_STRAY_TURN', undefined, `${attempts - cancelled} to ${attempts} requests, one per dsh attempt`, String(requests)))
  }
  return found
}

export const WITHIN_MODEL_AND_BUDGET = (trace: Trace): Finding[] => {
  const found: Finding[] = []
  const attempts = trace.steps.reduce((sum, step) => sum + step.attempts, 0)
  if (attempts > REQUEST_CAP) found.push(finding('ambient', 'WITHIN_BUDGET (live)', undefined, `at most ${REQUEST_CAP} requests`, String(attempts)))
  if (trace.budgetExceeded !== undefined) found.push(finding('ambient', 'WITHIN_BUDGET (live)', undefined, `no step past the cap of ${REQUEST_CAP} requests`, trace.budgetExceeded))
  for (const session of trace.sessions ?? []) {
    const wrong = [...session.models].filter(model => model !== MODEL && model !== '<synthetic>')
    if (wrong.length > 0) found.push(finding('ambient', 'MODEL_IS_HAIKU (live)', undefined, `only ${MODEL} in ${short(session.id)}`, wrong.join(', ')))
  }
  return found
}

export const BOUNDARIES_HOLD = (trace: Trace): Finding[] => [
  ...trace.parseErrors.map(error => finding('ambient', 'BOUNDARY (live)', undefined, `a ${error.source} shape the parser knows`, error.why)),
  ...trace.bridgeLogs.map(text => finding('ambient', 'BRIDGE_LOG (live)', undefined, 'no warning or error from the bridge', text)),
]

export const evaluate = (scenario: Scenario, trace: Trace): Finding[] => [
  ...LOADED(trace),
  ...DECISIONS_FOLLOW_RULE(scenario, trace),
  ...NO_SEND_AFTER_OUTPUT_ON_FALLBACK(scenario, trace),
  ...STEP_ENDS_AS_BUILT(scenario, trace),
  ...TOOL_STEPS_EXERCISE(scenario, trace),
  ...NO_LOST_RESULT(scenario, trace),
  ...ONE_SESSION_PER_SEGMENT(scenario, trace),
  ...SEEN_ONCE(scenario, trace),
  ...NO_LOST_RESULT_IN_CLI(trace),
  ...ONE_HOLDER(scenario, trace),
  ...NO_STRAY_TURN(trace),
  ...WITHIN_MODEL_AND_BUDGET(trace),
  ...BOUNDARIES_HOLD(trace),
]

export interface CheckResult {
  readonly id: CheckId
  readonly verdict: Verdict
  readonly reasons: readonly string[]
}

/** A check passes when every step it covers ran and nothing was found against it; a check that did not get to run is inconclusive, never a pass. */
export const verdictsOf = (scenario: Scenario, trace: Trace, findings: readonly Finding[]): CheckResult[] => CHECK_IDS.map(id => {
  const own = findings.filter(item => item.check === id)
  const covered = scenario.steps.flatMap((step, index) => (step.check === id ? [index + 1] : []))
  const missing = covered.filter(index => !trace.steps.some(step => step.index === index))
  const reasons = own.map(item => `${item.invariant}${item.step === undefined ? '' : ` step ${item.step}`}: expected ${item.expected}; observed ${item.observed}`)
  if (own.some(item => item.verdict === 'fail')) return { id, verdict: 'fail', reasons }
  const unreached = (id === 'load' ? trace.loaded === undefined : id === 'ambient' ? trace.steps.length === 0 : missing.length > 0)
    ? [`not reached: ${trace.stoppedBecause ?? 'the run ended first'}`] : []
  const open = [...reasons, ...unreached]
  return { id, verdict: open.length > 0 ? 'inconclusive' : 'pass', reasons: open }
})
