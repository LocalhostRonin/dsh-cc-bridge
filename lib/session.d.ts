import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm';
import type { McpResult } from './tools.ts';
export declare class UserInput implements AsyncIterable<SDKUserMessage> {
    private readonly queued;
    private waiting;
    private ended;
    write(message: SDKUserMessage): void;
    end(): void;
    [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage>;
}
export declare class Reading {
    readonly iterator: AsyncIterator<unknown>;
    private wake;
    constructor(iterator: AsyncIterator<unknown>);
    wait(pull: Promise<IteratorResult<unknown>>): Promise<IteratorResult<unknown> | undefined>;
    supersede(): void;
}
export declare class Round {
    usage: TokenUsage | undefined;
    index: number | undefined;
    kind: 'text' | 'reasoning' | 'tool-call' | undefined;
    call: {
        id: string;
        name: string;
    } | undefined;
    parts: string[];
    sawToolCall: boolean;
    message: 'open' | 'ended' | 'broken' | 'unstreamed' | undefined;
    announced: string[];
    surfaced: StreamChunk[];
    surface(chunk: StreamChunk): StreamChunk;
    closeBlock(): void;
    restart(): void;
    clear(): void;
}
export declare class BridgeSession {
    private state;
    private gone;
    private watched;
    private reading;
    private pull;
    private readonly waiting;
    private readonly delivered;
    readonly taken: Set<string>;
    readonly answered: Set<string>;
    readonly input: UserInput;
    readonly round: Round;
    iterator: AsyncIterator<unknown> | undefined;
    interrupt: (() => Promise<void>) | undefined;
    abort: (() => void) | undefined;
    toolNames: (sdkName: string) => string;
    noteAnswered(ids: Iterable<string>): void;
    awaitResult(toolUseId: string): Promise<McpResult>;
    deliver(toolUseId: string, result: McpResult): boolean;
    startReading(): Reading | undefined;
    holds(reading: Reading): boolean;
    read(reading: Reading): Promise<IteratorResult<unknown> | undefined>;
    accept(reading: Reading): boolean;
    get alive(): boolean;
    watchParked(readerSkips: (message: unknown) => boolean): void;
    kill(): void;
    watchCancel(signal: AbortSignal | undefined, onCancel: () => void): void;
    unwatchCancel(): void;
    close(): Promise<void>;
}
export declare class SessionStore {
    private readonly sessions;
    private readonly newest;
    private readonly closing;
    get(key: string): BridgeSession | undefined;
    claim(key: string): symbol;
    redeem(key: string, claim: symbol): boolean;
    open(key: string): BridgeSession;
    pendingClose(key: string): Promise<void> | undefined;
    drop(key: string, session?: BridgeSession): Promise<void>;
    closeAll(): Promise<void>;
}
//# sourceMappingURL=session.d.ts.map