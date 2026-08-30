/**
 * One CLI query, held open across the harness calls that a tool round needs.
 *
 * THE SHAPE OF THE PROBLEM. Both sides drive tools, and they disagree about who
 * blocks. The harness treats a tool round as two calls: `stream()` ends with a
 * `tool-calls` finish, the harness runs the tools, and it calls `stream()` again
 * with the results appended to the messages. The CLI treats it as one call that
 * never ended: it invokes our MCP tool and its query sits blocked inside that
 * handler until the handler returns.
 *
 * So the query cannot be closed when the first `stream()` returns; it has to be
 * parked, with the MCP handler still awaiting, and resumed when the results
 * arrive on the next call. That is what this holds.
 *
 * A RESULT CAN ARRIVE BEFORE ITS HANDLER. The harness may deliver a result
 * before the CLI has got round to invoking the tool, so delivery writes into
 * `delivered` and the handler checks there first rather than assuming it will
 * be the one waiting. Assuming an order here deadlocks the pair.
 *
 * @module dsh-claude-bridge/session
 */
import type { McpResult } from './tools.ts';
export declare class BridgeSession {
    /** Handlers parked inside the CLI's query, by tool-use id. */
    private readonly waiting;
    /** Results that arrived before the handler that wants them. */
    private readonly delivered;
    /** Tool-use ids the CLI has asked for and the harness has not yet answered. */
    readonly outstanding: Set<string>;
    /** The live query, held so a later call can resume rather than restart it. */
    iterator: AsyncIterator<unknown> | undefined;
    /** Ends the CLI child when this session is abandoned. */
    interrupt: (() => Promise<void>) | undefined;
    /** Maps a tool name the CLI reported back to the harness's own. */
    toolNames: ((sdkName: string) => string) | undefined;
    /**
     * Wait for the harness to answer one call. Called from inside the MCP handler,
     * so this promise is what keeps the CLI's query parked.
     */
    awaitResult(toolUseId: string): Promise<McpResult>;
    /**
     * Hand one result back to the CLI.
     *
     * @returns whether anything was waiting for it. A false here is not an error:
     *   it means the result outran the call, and it is held for the handler.
     */
    deliver(toolUseId: string, result: McpResult): boolean;
    /** Whether this session is mid tool round and expects results. */
    get awaitingResults(): boolean;
    /** End the CLI child and drop everything parked on it. */
    close(): Promise<void>;
}
/** Sessions by harness session id, so one conversation keeps one CLI query. */
export declare class SessionStore {
    private readonly sessions;
    get(key: string): BridgeSession | undefined;
    open(key: string): BridgeSession;
    drop(key: string): Promise<void>;
    closeAll(): Promise<void>;
}
//# sourceMappingURL=session.d.ts.map