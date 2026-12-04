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
export const EFFORT = {
    minimal: 'low',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'max',
    max: 'max',
};
export const REASONING = {
    efforts: Object.entries(EFFORT).map(([id, cli]) => ({
        id: id,
        name: id === cli ? id : `${id} (CLI ${cli})`,
    })),
};
//# sourceMappingURL=models.js.map