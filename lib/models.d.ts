import type { LlmModelReasoningInfo, ModelModality } from '@deepseek-ai/dsh-llm';
type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export declare const MODELS: readonly [{
    readonly id: "claude-opus-5-6";
    readonly name: "Claude Opus 5.6";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "medium";
}, {
    readonly id: "claude-sonnet-5-6";
    readonly name: "Claude Sonnet 5.6";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "medium";
}, {
    readonly id: "claude-fable-5-2";
    readonly name: "Claude Fable 5.2";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "medium";
}, {
    readonly id: "claude-opus-5-5";
    readonly name: "Claude Opus 5.5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "medium";
}, {
    readonly id: "claude-sonnet-5-5";
    readonly name: "Claude Sonnet 5.5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "medium";
}, {
    readonly id: "claude-haiku-5-5";
    readonly name: "Claude Haiku 5.5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "medium";
}, {
    readonly id: "claude-opus-5";
    readonly name: "Claude Opus 5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "high";
}, {
    readonly id: "claude-sonnet-5";
    readonly name: "Claude Sonnet 5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "high";
}, {
    readonly id: "claude-fable-5";
    readonly name: "Claude Fable 5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "high";
}, {
    readonly id: "claude-opus-4-8";
    readonly name: "Claude Opus 4.8";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "high";
}, {
    readonly id: "claude-opus-4-7";
    readonly name: "Claude Opus 4.7";
    readonly contextWindow: 200000;
    readonly longContext: "default";
    readonly resolution: "high";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "xhigh";
}, {
    readonly id: "claude-opus-4-6";
    readonly name: "Claude Opus 4.6";
    readonly contextWindow: 200000;
    readonly longContext: "opt-in";
    readonly resolution: "standard";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "high";
}, {
    readonly id: "claude-sonnet-4-6";
    readonly name: "Claude Sonnet 4.6";
    readonly contextWindow: 200000;
    readonly longContext: "opt-in";
    readonly resolution: "standard";
    readonly efforts: readonly Effort[];
    readonly defaultEffort: "high";
}, {
    readonly id: "claude-haiku-4-5";
    readonly name: "Claude Haiku 4.5";
    readonly contextWindow: 200000;
    readonly longContext: "none";
    readonly resolution: "standard";
    readonly efforts: readonly [];
}];
export type ModelId = (typeof MODELS)[number]['id'];
export declare function cliModelId(model: string, longContext: boolean): string;
export declare function contextWindowFor(model: string, longContext: boolean): number;
export declare function reasoningFor(model: string): LlmModelReasoningInfo | undefined;
export declare function offeredEffort(model: string, requested: string): string | undefined;
export declare function imageTierFor(model: string): {
    readonly longEdge: number;
    readonly visualTokens: number;
};
export declare function inputModalitiesFor(model: string): readonly ModelModality[] | undefined;
export {};
//# sourceMappingURL=models.d.ts.map