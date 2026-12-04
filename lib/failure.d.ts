/**
 * What a failed CLI result becomes: the pure mapping from the result message to
 * the code, status and message of the harness error the turn ends with.
 *
 * The CLI reports a failed query as a `result` message: either a success-shaped
 * one with `is_error` set (an API error such as 429 or 529, or a prompt that is
 * too long), or an `error_*` subtype (max turns, execution error, budget). Left
 * unread, the stream just ends and the turn finishes as an empty stop.
 *
 * Nothing here is retried. By the time a result carries a 429 or 529 the CLI has
 * spent its own retries (the `api_retry` notices), and asking the host to start
 * the child again would stack up to five more on top of them. dsh-llm decides
 * retry by `code` alone (`resolveRetryPolicy`, `retryableCodes` in its
 * retry-policy module) and `LlmErrorOptions` has no per-error override, so a
 * transient failure cannot keep `RATE_LIMIT` or `SERVER` here: those are in the
 * default retryable set. It takes `UNKNOWN`, the harness's own code for a
 * failure it cannot classify, and the message says what it was. Anything that
 * could bill on a repeat is `QUOTA`, which the default set also leaves out.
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