/**
 * The continuity rule as a pure oracle: one dsh conversation is one Claude Code session until what the CLI has seen
 * stops being a prefix of dsh's history. specs/session-continuity/session.qnt models it, src/continuity.ts (`planFor`)
 * implements it, and tests/live-compat.test.mjs holds this function equal to `planFor` on the abstract situations.
 */

import type { Mode } from './events.ts'

/** How the previous call ended, as seen from outside the bridge. */
export type Outcome = 'none' | 'clean-end' | 'tool-calls' | 'aborted'

export interface Expected {
  readonly mode: Mode
  readonly reason: 'no-record' | 'prefix'
}

/** The decision for a call that follows a call that ended as `previous`. An abort forgets the record, so the next call starts over. */
export const expectedAfter = (previous: Outcome): Expected => {
  switch (previous) {
    case 'none':
    case 'aborted':
      return { mode: 'fresh', reason: 'no-record' }
    case 'clean-end':
      return { mode: 'resume', reason: 'prefix' }
    case 'tool-calls':
      return { mode: 'deliver', reason: 'prefix' }
  }
}

/** The decisions for a run of calls that follows a call that ended as `before`; `ends` is how each call of the run ended. */
export const expectedDecisions = (before: Outcome, ends: readonly Outcome[]): Expected[] => {
  const decisions: Expected[] = []
  let previous = before
  for (const end of ends) {
    decisions.push(expectedAfter(previous))
    previous = end
  }
  return decisions
}

export const describeExpected = (expected: Expected): string => `${expected.mode}/${expected.reason}`
