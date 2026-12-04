import type { LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm';
export declare const MODELS: readonly [{
    readonly id: "claude-fable-5-2";
    readonly name: "Claude Fable 5.2";
    readonly contextWindow: 200000;
    readonly longContext: "default";
}, {
    readonly id: "claude-opus-5-5";
    readonly name: "Claude Opus 5.5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
}, {
    readonly id: "claude-sonnet-5-5";
    readonly name: "Claude Sonnet 5.5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
}, {
    readonly id: "claude-haiku-5-5";
    readonly name: "Claude Haiku 5.5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
}, {
    readonly id: "claude-opus-5";
    readonly name: "Claude Opus 5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
}, {
    readonly id: "claude-sonnet-5";
    readonly name: "Claude Sonnet 5";
    readonly contextWindow: 200000;
    readonly longContext: "default";
}, {
    readonly id: "claude-fable-5";
    readonly name: "Claude Fable 5";
    readonly contextWindow: 200000;
    readonly longContext: "none";
}, {
    readonly id: "claude-opus-4-8";
    readonly name: "Claude Opus 4.8";
    readonly contextWindow: 200000;
    readonly longContext: "default";
}, {
    readonly id: "claude-opus-4-7";
    readonly name: "Claude Opus 4.7";
    readonly contextWindow: 200000;
    readonly longContext: "default";
}, {
    readonly id: "claude-opus-4-6";
    readonly name: "Claude Opus 4.6";
    readonly contextWindow: 200000;
    readonly longContext: "opt-in";
}, {
    readonly id: "claude-sonnet-4-6";
    readonly name: "Claude Sonnet 4.6";
    readonly contextWindow: 200000;
    readonly longContext: "opt-in";
}, {
    readonly id: "claude-haiku-4-5";
    readonly name: "Claude Haiku 4.5";
    readonly contextWindow: 200000;
    readonly longContext: "none";
}];
export type ModelId = (typeof MODELS)[number]['id'];
export declare function cliModelId(model: string, longContext: boolean): string;
export declare function contextWindowFor(model: string, longContext: boolean): number;
export declare const EFFORT: Record<string, string>;
export declare const REASONING: LlmModelReasoningInfo;
//# sourceMappingURL=models.d.ts.map