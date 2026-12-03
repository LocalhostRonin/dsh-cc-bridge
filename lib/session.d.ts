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
 * A RESULT CAN ARRIVE BEFORE ITS HANDLER, and the two facts that follow from
 * that drive the whole design here. The harness answers a call the moment it
 * has the answer; the CLI dispatches its MCP calls when it gets to them, one
 * at a time. Neither order is guaranteed and both really happen.
 *
 *   1. Delivery is written into `delivered` when no handler is waiting yet, and
 *      `awaitResult` looks there first. Assuming an order here deadlocks the
 *      pair.
 *   2. What the round is waiting FOR is `expected`, not `outstanding`. Expected
 *      ids are recorded when the adapter reports the calls to the harness,
 *      which is a fact about what was said rather than a race against the
 *      child. Gating on the dispatched set instead loses every result whose
 *      handler had not run yet, and those results never come round again: the
 *      harness appends each one once.
 *
 * @module dsh-claude-bridge/session
 */
import type { McpResult } from './tools.ts';
export declare class BridgeSession {
    private state;
    /** Handlers parked inside the CLI's query, by tool-use id. */
    private readonly waiting;
    /** Results that arrived before the handler that wants them. */
    private readonly delivered;
    /** Tool-use ids the CLI has asked for and the harness has not yet answered. */
    readonly outstanding: Set<string>;
    /**
     * Tool-use ids reported to the harness for the round now parked.
     *
     * This is the round's identity: it is written when the calls are announced,
     * so it does not depend on how far the child has got through dispatching
     * them. Emptied as each result lands.
     */
    readonly expected: Set<string>;
    /** The live query, held so a later call can resume rather than restart it. */
    iterator: AsyncIterator<unknown> | undefined;
    /** Ends the CLI child when this session is abandoned. */
    interrupt: (() => Promise<void>) | undefined;
    /** Aborts the child directly, for the case where it is not answering. */
    abort: (() => void) | undefined;
    /** Maps a tool name the CLI reported back to the harness's own. */
    toolNames: ((sdkName: string) => string) | undefined;
    /** Record the calls just reported to the harness as this round's expected set. */
    expect(ids: Iterable<string>): void;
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
    /**
     * Whether this session is mid tool round and expects results.
     *
     * Answered from what was announced, so it is already true in the window
     * between reporting a call and the child dispatching it.
     */
    get awaitingResults(): boolean;
    /**
     * Run `onCancel` when `signal` aborts, for as long as this round stays parked.
     *
     * The harness aborts one signal for a whole turn, and a tool round is the
     * stretch of that turn where no `stream()` is reading the child. Without this
     * the child sits idle until the next prompt or shutdown.
     */
    watchCancel(signal: AbortSignal | undefined, onCancel: () => void): void;
    /** Disarm the cancel guard, as when the parked round resumes. */
    unwatchCancel(): void;
    /** End the CLI child and drop everything parked on it. */
    close(): Promise<void>;
}
/** Sessions by harness session id, so one conversation keeps one CLI query. */
export declare class SessionStore {
    private readonly sessions;
    get(key: string): BridgeSession | undefined;
    /** Take the key for a new session, returning it. Any prior holder is the caller's to close. */
    open(key: string): BridgeSession;
    /**
     * Close one session and release its key.
     *
     * IDENTITY, NOT JUST THE KEY. A second call can arrive on a session id that
     * already has a live query, and when it does the two overlap under one key.
     * Removing by key alone lets whichever finishes first evict the other's live
     * session and interrupt a child that is still mid-answer, so `session` is
     * checked against the current holder before the key is released.
     */
    drop(key: string, session?: BridgeSession): Promise<void>;
    closeAll(): Promise<void>;
}
//# sourceMappingURL=session.d.ts.map