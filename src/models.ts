
import type { LlmModelReasoningInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'

type LongContext = 'default' | 'opt-in' | 'none'

export const MODELS = [
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 200_000, longContext: 'default' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextWindow: 200_000, longContext: 'default' },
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

const LONG_CONTEXT_WINDOW = 1_000_000

function asksForLongContext(model: string, longContext: boolean): boolean {
  const known = MODELS.find(entry => entry.id === model)
  const mode: LongContext | undefined = known?.longContext
  return mode === 'default' || (mode === 'opt-in' && longContext)
}

export function cliModelId(model: string, longContext: boolean): string {
  return asksForLongContext(model, longContext) ? `${model}[1m]` : model
}

export function contextWindowFor(model: string, longContext: boolean): number {
  const known = MODELS.find(entry => entry.id === model)
  if (known === undefined) return 200_000
  return asksForLongContext(model, longContext) ? LONG_CONTEXT_WINDOW : known.contextWindow
}

export const EFFORT: Record<string, string> = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'max',
  max: 'max',
}

export const REASONING: LlmModelReasoningInfo = {
  efforts: Object.entries(EFFORT).map(([id, cli]) => ({
    id: id as ReasoningEffortId,
    name: id === cli ? id : `${id} (CLI ${cli})`,
  })),
}
