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

/** What the harness offers, newest first. Mirrors what the CLI itself accepts. */
export const MODELS = [
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', contextWindow: 200_000, longContext: true },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 200_000, longContext: true },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 200_000, longContext: true },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextWindow: 200_000, longContext: true },
  { id: 'claude-opus-5', name: 'Claude Opus 5', contextWindow: 200_000, longContext: true },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', contextWindow: 200_000, longContext: true },
  { id: 'claude-fable-5', name: 'Claude Fable 5', contextWindow: 200_000, longContext: false },
  { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', contextWindow: 200_000, longContext: false },
  { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', contextWindow: 200_000, longContext: false },
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', contextWindow: 200_000, longContext: true },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200_000, longContext: true },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200_000, longContext: false },
] as const

export type ModelId = (typeof MODELS)[number]['id']

/** The one-million-token window, and what it costs to ask for. */
const LONG_CONTEXT_WINDOW = 1_000_000

/**
 * The id the CLI is actually given, which is not the id the harness selects by.
 *
 * The long window is requested with a `[1m]` suffix on the model id. It is not
 * free on every plan: outside Max it draws extra usage, so it is opt-in through
 * config rather than applied because a model supports it.
 */
export function cliModelId(model: string, longContext: boolean): string {
  const known = MODELS.find(entry => entry.id === model)
  return longContext && known?.longContext === true ? `${model}[1m]` : model
}

/** The window to report, which widens with the same opt-in that widens the request. */
export function contextWindowFor(model: string, longContext: boolean): number {
  const known = MODELS.find(entry => entry.id === model)
  if (known === undefined) return 200_000
  return longContext && known.longContext ? LONG_CONTEXT_WINDOW : known.contextWindow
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
