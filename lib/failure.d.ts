/**
 * What a failed CLI result becomes: the pure mapping from the result message to
 * the code, status and message of the harness error the turn ends with.
 *
 * The CLI reports a failed query as a `result` message: either a success-shaped
 * one with `is_error` set (an API error such as 429 or 529, or a prompt that is
 * too long), or an `error_*` subtype (max turns, execution error, budget). Left
 * unread, the stream just ends and the turn finishes as an empty stop.
 *
 * Nothing here is retried: starting the child again after the CLI gave up would
 * stack host retries on top of its own. dsh-llm decides retry by `code` alone
 * (`resolveRetryPolicy`, `retryableCodes` in its retry-policy module) and
 * `LlmErrorOptions` has no per-error override, so a transient failure cannot
 * keep `RATE_LIMIT` or `SERVER` here: those are in the default retryable set. It
 * takes `UNKNOWN`, the harness's own code for a failure it cannot classify, and
 * the message says what it was. Anything that could bill on a repeat is `QUOTA`,
 * which the default set also leaves out. A prompt that does not fit the context
 * window is `CONTEXT_WINDOW_EXCEEDED`, the code dsh-llm names for it and that
 * consumers route on instead of reading the message.
 *
 * The result does not say whether the CLI retried before it gave up (2.1.336
 * retries a 429 that carries none of the rate-limit headers; 2.1.141 never
 * retries a subscriber's 429), so no message claims either. It says what the
 * CLI said, the status, and that the bridge does not retry it.
 *
 * The out-of-extra-usage refusal and the rate-limit reports are the billing
 * guard's and are read before this runs; see `billing.ts`.
 *
 * @module dsh-claude-bridge/failure
 */
/** The harness error a failed result maps to. `status` is an HTTP status from 400 to 599 when the CLI gave one. */
export interface ResultFailure {
    code: string;
    status?: number;
    message: string;
}
/**
 * Whether an SDK message is a failed result, and if so the error it maps to.
 * Any `result` that is not a success, or whose `is_error` is set, is a failure.
 *
 * @param message - one message from the CLI's stream.
 * @returns the failure, or `undefined` for anything else.
 */
export declare const errorResultOf: (message: unknown) => ResultFailure | undefined;
//# sourceMappingURL=failure.d.ts.map