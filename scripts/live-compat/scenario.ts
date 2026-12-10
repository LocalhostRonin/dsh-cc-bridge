/**
 * The scenario as data: what the harness sends, in order, and what each step costs. The rule it is held to is
 * rule.ts; the invariants it is checked against are invariants.ts.
 */

export const MODEL = 'claude-haiku-5-5'
export const MODEL_NAME = 'Claude Haiku 5.5'
export const PROVIDER = 'claude-bridge'
export const REQUEST_CAP = 10

export const CHECK_IDS = ['load', 'continuity', 'tool-round', 'parallel-tools', 'cancel', 'ambient'] as const
export type CheckId = (typeof CHECK_IDS)[number]

interface StepBase {
  readonly check: CheckId
  readonly nonce: string
  readonly prompt: string
  /** What the model's reply must contain when the bridge carried the data it asked about; undefined when the reply proves nothing. */
  readonly expect: string | undefined
  /** The names of the witnesses in specs/session-continuity/session.qnt this step exercises. */
  readonly witnesses: readonly string[]
}

export interface SendStep extends StepBase { readonly kind: 'send' }
export interface ToolRoundStep extends StepBase { readonly kind: 'tool-round'; readonly files: readonly [string] }
export interface ParallelToolsStep extends StepBase { readonly kind: 'parallel-tools'; readonly files: readonly [string, string] }
export interface CancelStep extends StepBase { readonly kind: 'cancel'; readonly afterTextDeltas: number }

export type Step = SendStep | ToolRoundStep | ParallelToolsStep | CancelStep

export interface Scenario {
  /** Files the tool steps read, by name, with their contents. */
  readonly files: Readonly<Record<string, string>>
  readonly steps: readonly Step[]
}

export const requestsOf = (step: Step): number => {
  switch (step.kind) {
    case 'send':
    case 'cancel':
      return 1
    case 'tool-round':
    case 'parallel-tools':
      return 2
  }
}

export const plannedRequests = (scenario: Scenario): number => scenario.steps.reduce((sum, step) => sum + requestsOf(step), 0)

const CANCEL_AFTER_TEXT_DELTAS = 3

/** The default scenario. `seed` makes every nonce and file token unique to one run; `workdir` is where the files are seeded. */
export const buildScenario = (seed: string, workdir: string): Scenario => {
  const nonce = (index: number): string => `${seed}-${index}`
  const word = `PLUM-${seed}`
  const tokenA = `TOKEN-A-${seed}`
  const tokenB = `TOKEN-B-${seed}`
  const fileA = `${workdir}/a.txt`
  const fileB = `${workdir}/b.txt`
  return {
    files: { 'a.txt': `${tokenA}\n`, 'b.txt': `${tokenB}\n` },
    steps: [
      {
        kind: 'send', check: 'continuity', nonce: nonce(1), expect: undefined, witnesses: [],
        prompt: `[ref ${nonce(1)}] Remember this secret word for later: ${word}. Reply with exactly: ACK`,
      },
      {
        kind: 'send', check: 'continuity', nonce: nonce(2), expect: undefined, witnesses: ['wResumeAcrossTurns'],
        prompt: `[ref ${nonce(2)}] Reply with exactly: ACK`,
      },
      {
        kind: 'send', check: 'continuity', nonce: nonce(3), expect: word, witnesses: ['wResumeAcrossTurns'],
        prompt: `[ref ${nonce(3)}] What was the secret word I asked you to remember? Reply with exactly: WORD <the word>`,
      },
      {
        kind: 'tool-round', check: 'tool-round', nonce: nonce(4), expect: tokenA, witnesses: ['wDeliver'], files: [fileA],
        prompt: `[ref ${nonce(4)}] Use the read tool to read the file ${fileA}. Then reply with exactly: SEEN <the contents of the file>`,
      },
      {
        kind: 'parallel-tools', check: 'parallel-tools', nonce: nonce(5), expect: `${tokenA} ${tokenB}`, witnesses: ['wDeliver'], files: [fileA, fileB],
        prompt: `[ref ${nonce(5)}] Read two files with the read tool: ${fileA} and ${fileB}. Make both read calls in the same step, in parallel, without waiting for the first result before the second call. Then reply with exactly: BOTH <contents of the first file> <contents of the second file>`,
      },
      {
        kind: 'cancel', check: 'cancel', nonce: nonce(6), expect: undefined, witnesses: ['wAbortFlight'], afterTextDeltas: CANCEL_AFTER_TEXT_DELTAS,
        prompt: `[ref ${nonce(6)}] Count from 1 to 500, one number per line, with nothing else in your reply.`,
      },
      {
        kind: 'send', check: 'cancel', nonce: nonce(7), expect: word, witnesses: [],
        prompt: `[ref ${nonce(7)}] What was the secret word I asked you to remember? Reply with exactly: WORD <the word>`,
      },
    ],
  }
}
