import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { BridgeConfig } from './config.ts';
export declare class ClaudeBridgeAdapter extends LlmAdapter {
    private readonly sessions;
    private hold;
    private readonly config;
    constructor(config: BridgeConfig);
    dispose(): Promise<void>;
    providerInfo(provider: string): LlmProviderInfo;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo>;
    prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<{
        model: LlmResolvedModelInfo;
        stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>;
    }>;
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    private begin;
    private consume;
    private holdUntil;
}
//# sourceMappingURL=adapter.d.ts.map