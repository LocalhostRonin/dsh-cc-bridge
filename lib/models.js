import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
const LOW_TO_MAX = ['low', 'medium', 'high', 'xhigh', 'max'];
const LOW_TO_MAX_WITHOUT_XHIGH = ['low', 'medium', 'high', 'max'];
export const MODELS = [
    { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'medium' },
    { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'medium' },
    { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'medium' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'medium' },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'medium' },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'medium' },
    { id: 'claude-opus-5', name: 'Claude Opus 5', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'high' },
    { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'high' },
    { id: 'claude-fable-5', name: 'Claude Fable 5', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'high' },
    { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'high' },
    { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', contextWindow: 200_000, longContext: 'default', resolution: 'high', efforts: LOW_TO_MAX, defaultEffort: 'xhigh' },
    { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', contextWindow: 200_000, longContext: 'opt-in', resolution: 'standard', efforts: LOW_TO_MAX_WITHOUT_XHIGH, defaultEffort: 'high' },
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200_000, longContext: 'opt-in', resolution: 'standard', efforts: LOW_TO_MAX_WITHOUT_XHIGH, defaultEffort: 'high' },
    { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200_000, longContext: 'none', resolution: 'standard', efforts: [] },
];
const LONG_CONTEXT_WINDOW = 1_000_000;
function asksForLongContext(model, longContext) {
    const known = MODELS.find(entry => entry.id === model);
    const mode = known?.longContext;
    return mode === 'default' || (mode === 'opt-in' && longContext);
}
export function cliModelId(model, longContext) {
    return asksForLongContext(model, longContext) ? `${model}[1m]` : model;
}
export function contextWindowFor(model, longContext) {
    const known = MODELS.find(entry => entry.id === model);
    if (known === undefined)
        return 200_000;
    return asksForLongContext(model, longContext) ? LONG_CONTEXT_WINDOW : known.contextWindow;
}
export function reasoningFor(model) {
    const known = MODELS.find(entry => entry.id === model);
    if (known === undefined || known.defaultEffort === undefined)
        return undefined;
    return {
        efforts: known.efforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })),
        defaultEffort: ReasoningEffortId(known.defaultEffort),
    };
}
export function offeredEffort(model, requested) {
    const offered = MODELS.find(entry => entry.id === model)?.efforts ?? [];
    return offered.includes(requested) ? requested : undefined;
}
const IMAGE_TIERS = {
    high: { longEdge: 2000, visualTokens: 4784 },
    standard: { longEdge: 1568, visualTokens: 1568 },
};
export function imageTierFor(model) {
    const known = MODELS.find(entry => entry.id === model);
    return IMAGE_TIERS[known?.resolution ?? 'standard'];
}
export function inputModalitiesFor(model) {
    return MODELS.some(entry => entry.id === model) ? ['text', 'image'] : undefined;
}
//# sourceMappingURL=models.js.map