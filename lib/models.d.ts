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
import type { LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm';
/** What the harness offers, newest first. Mirrors what the CLI itself accepts. */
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
    readonly longContext: "opt-in";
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
/**
 * The id the CLI is actually given, which is not the id the harness selects by.
 *
 * The long window is requested with a `[1m]` suffix on the model id. `[1m]` is
 * sent rather than the bare id because the bare id is 200K on some plans for
 * some models (Opus 5 on Max, Opus 4.8 on three of four conditions) and ties
 * everywhere else. Whether a request Extra Usage would pay for is allowed is
 * the billing guard's decision, not this function's.
 */
export declare function cliModelId(model: string, longContext: boolean): string;
/** The window to report, which widens exactly when the request does. */
export declare function contextWindowFor(model: string, longContext: boolean): number;
/** Harness reasoning effort to the CLI's own vocabulary, least to greatest. */
export declare const EFFORT: Record<string, string>;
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
export declare const REASONING: LlmModelReasoningInfo;
//# sourceMappingURL=models.d.ts.map