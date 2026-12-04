import type { McpResult } from './tools.ts';
export declare class BridgeSession {
    private state;
    private readonly waiting;
    private readonly delivered;
    readonly outstanding: Set<string>;
    readonly expected: Set<string>;
    iterator: AsyncIterator<unknown> | undefined;
    interrupt: (() => Promise<void>) | undefined;
    abort: (() => void) | undefined;
    toolNames: ((sdkName: string) => string) | undefined;
    expect(ids: Iterable<string>): void;
    awaitResult(toolUseId: string): Promise<McpResult>;
    deliver(toolUseId: string, result: McpResult): boolean;
    get awaitingResults(): boolean;
    watchCancel(signal: AbortSignal | undefined, onCancel: () => void): void;
    unwatchCancel(): void;
    close(): Promise<void>;
}
export declare class SessionStore {
    private readonly sessions;
    get(key: string): BridgeSession | undefined;
    open(key: string): BridgeSession;
    drop(key: string, session?: BridgeSession): Promise<void>;
    closeAll(): Promise<void>;
}
//# sourceMappingURL=session.d.ts.map