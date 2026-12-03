/**
 * A DeepSeek Harness LLM adapter that answers through the Claude Code CLI.
 *
 * WHY THIS EXISTS AND WHY IT IS NOT pi-ai's `anthropic` ROUTE. The harness can
 * already sign in to Anthropic with a Pro or Max account, and that route works.
 * It bills per token from extra usage rather than against the plan. Driving the
 * CLI through the Agent SDK is the mechanism that draws on the plan instead, so
 * the difference between the two routes is money, not capability.
 *
 * @module dsh-claude-bridge/adapter
 */
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { BridgeConfig } from './config.ts';
export declare class ClaudeBridgeAdapter extends LlmAdapter {
    private readonly config;
    private readonly sessions;
    /**
     * The stop that new requests are refused under until the plan resets. Held per
     * adapter instance, so a reloaded plugin starts clean. It rests on the last
     * report this adapter saw, so a reset earlier than reported, or Extra Usage
     * changed by hand, is not noticed until the reported time passes. `family` is
     * set when the closed window belongs to one model family, and then only that
     * family is refused; undefined refuses every model.
     */
    private hold;
    constructor(config: BridgeConfig);
    /** Drop every parked CLI child. Called when the plugin is disposed. */
    dispose(): Promise<void>;
    providerInfo(provider: string): LlmProviderInfo;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo>;
    /**
     * Bind model metadata and the dispatch that follows it to one generation.
     *
     * DEFINED HERE RATHER THAN INHERITED. `@deepseek-ai/dsh-llm` 0.1.1-rc.2 ships
     * two builds of `LlmAdapter`, and only one carries a default `prepareCall`:
     * the runtime that calls it lives in `lib/types/`, while the package root
     * resolves to `lib/`, whose base class has no such method. An adapter that
     * relies on inheriting it registers cleanly, answers `listModels` and
     * `resolveModel`, and then fails on the first real call with
     * "adapter.prepareCall is not a function". Stating it costs three lines and
     * does not care which build wins. The types the package root exposes do not
     * declare it either, so it carries no `override`.
     */
    prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<{
        model: LlmResolvedModelInfo;
        stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>;
    }>;
    /**
     * Stream one call, resuming a parked tool round when there is one.
     *
     * The harness's half of a tool round is two calls; the CLI's half is one call
     * that never ended. Which of those this is gets decided first, because a fresh
     * query here would abandon a child that is still blocked inside our own MCP
     * handler.
     */
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    /**
     * Start a CLI query and the tool server it answers through.
     *
     * @param store - whether this session takes the session key. Only a call that
     *   can park needs to be findable by a later one. A detached call is offered
     *   no tools whatever the host passed, so it cannot park and has no use for
     *   the key; it must not evict a round parked under the same id.
     */
    private begin;
    /**
     * Read the CLI's stream until this harness turn ends.
     *
     * A turn that ended in tool use RETURNS WITHOUT CLOSING the session: the child
     * is still parked inside our MCP handler and the next call resumes it here.
     * Any other ending closes it, because nothing is coming back for it.
     *
     * @param store - whether `stream()` stored this session. One that was not
     *   cannot park, so a tool call the model makes on it is not announced.
     */
    private consume;
    /**
     * Refuse new requests until a stop's reset passes. Recorded only when the
     * reset is known and still ahead, since a refusal with no end time would
     * never lift, and not under allowExtraUsage, which has already decided Extra
     * Usage may pay.
     */
    private holdUntil;
}
//# sourceMappingURL=adapter.d.ts.map