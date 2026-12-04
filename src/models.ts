/**
 * The model catalogue this bridge serves.
 *
 * Costs are not modelled. Usage on this route draws on a Claude subscription
 * plan rather than per-token billing, so a dollar figure computed here would be
 * a fiction, and a fiction in the place a reader looks for a real number is
 * worse than an absent one.
 *
 * @module dsh-claude-bridge/models
 */

import type { LlmModelReasoningInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'

/**
 * How a model gets the one-million-token window, from what the Agent SDK served
 * on subscription logins (pi-claude-bridge `diag/CONTEXT-SIZE.md`, "Served
 * context windows"):
 *
 * - `default`: `[1m]` served 1M with Extra Usage off on every plan measured, so
 *   it is asked for with no setting.
 * - `opt-in`: `[1m]` is rejected on some plan or credit state (Opus 4.6 off Max,
 *   Sonnet 4.6 without Extra Usage), or was never measured (Haiku 5.5). Only
 *   `longContext` asks for it.
 * - `none`: not served (Haiku 4.5), or gated on credits where nothing here can
 *   tell (Fable 5).
 */
type LongContext = 'default' | 'opt-in' | 'none'

/** What the harness offers, newest first. Mirrors what the CLI itself accepts. */
export const MODELS = [
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextWindow: 200_000, longContext: 'opt-in' },
  { id: 'claude-opus-5', name: 'Claude Opus 5', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-fable-5', name: 'Claude Fable 5', contextWindow: 200_000, longContext: 'none' },
  { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', contextWindow: 200_000, longContext: 'opt-in' },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200_000, longContext: 'opt-in' },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200_000, longContext: 'none' },
] as const satisfies readonly { id: string; name: string; contextWindow: number; longContext: LongContext }[]

export type ModelId = (typeof MODELS)[number]['id']

/** The one-million-token window. */
const LONG_CONTEXT_WINDOW = 1_000_000

/** Whether the 1M window is asked for: always for `default` models, on `longContext` for `opt-in` ones. */
function asksForLongContext(model: string, longContext: boolean): boolean {
  const known = MODELS.find(entry => entry.id === model)
  const mode: LongContext | undefined = known?.longContext
  return mode === 'default' || (mode === 'opt-in' && longContext)
}

/**
 * The id the CLI is actually given, which is not the id the harness selects by.
 *
 * The long window is requested with a `[1m]` suffix on the model id. `[1m]` is
 * sent rather than the bare id because the bare id is 200K on some plans for
 * some models (Opus 5 on Max, Opus 4.8 on three of four conditions) and ties
 * everywhere else. Whether a request Extra Usage would pay for is allowed is
 * the billing guard's decision, not this function's.
 */
export function cliModelId(model: string, longContext: boolean): string {
  return asksForLongContext(model, longContext) ? `${model}[1m]` : model
}

/** The window to report, which widens exactly when the request does. */
export function contextWindowFor(model: string, longContext: boolean): number {
  const known = MODELS.find(entry => entry.id === model)
  if (known === undefined) return 200_000
  return asksForLongContext(model, longContext) ? LONG_CONTEXT_WINDOW : known.contextWindow
}

/** Harness reasoning effort to the CLI's own vocabulary, least to greatest. */
export const EFFORT: Record<string, string> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'max',
  max: 'max',
}

/**
 * The efforts every model advertises, derived from {@link EFFORT} so the list
 * the harness validates against and the map the CLI is given cannot drift.
 *
 * ADVERTISING IS NOT OPTIONAL. The harness checks a requested effort against
 * the exact model's `reasoning` metadata before any provider I/O, and a model
 * that advertises none rejects every effort with UNSUPPORTED_REASONING_EFFORT.
 * Without this the EFFORT map above was unreachable.
 *
 * No `defaultEffort`: its absence keeps the CLI's own default for callers that
 * name no effort, which is how this route has behaved so far.
 */
export const REASONING: LlmModelReasoningInfo = {
  efforts: Object.entries(EFFORT).map(([id, cli]) => ({
    id: id as ReasoningEffortId,
    name: id === cli ? id : `${id} (CLI ${cli})`,
  })),
}
