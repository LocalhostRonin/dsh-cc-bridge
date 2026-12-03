/**
 * The billing guard's pure half: which state a rate-limit report puts the
 * account in, what that state does to a request, and which result text is the
 * out-of-extra-usage refusal.
 *
 * The bridge exists to land usage on the plan, so Extra Usage must never be paid
 * for silently, and a stop must never be retried into a bill. Nothing here
 * touches the CLI or the clock; the adapter feeds it the CLI's messages.
 *
 * @module dsh-claude-bridge/billing
 */
/**
 * What a rate-limit report says about who pays.
 *
 * - `plan`: the plan window is open, or the report says nothing about billing.
 * - `warn`: the plan window is near its limit. Still the plan paying.
 * - `would-bill`: the plan window is rejected while Extra Usage is available,
 *   so going on would draw on it.
 * - `billed`: Extra Usage is paying for this request.
 * - `exhausted`: the plan window is rejected and Extra Usage cannot take over.
 */
export type BillingState = 'plan' | 'warn' | 'would-bill' | 'billed' | 'exhausted';
/** Whether a request goes on, and if not, the error the harness is given. */
export type BillingVerdict = {
    readonly stop: false;
} | {
    readonly stop: true;
    readonly code: string;
    readonly message: string;
};
/**
 * The state a `rate_limit_info` report puts the account in.
 *
 * `overageInUse` is read although the SDK's declared type has no such field:
 * pi-claude-bridge logs it on requests Extra Usage paid for while
 * `isUsingOverage` stayed false. The CLI bundled with SDK 0.2.141 does not emit
 * it, so against that binary only `isUsingOverage` can show a bill. Billing is
 * claimed only on a literal `true`, so a stringly flag is not evidence of a
 * charge. A plain `allowed` report with Extra Usage merely switched on is
 * `plan`: users who only have it enabled are not blocked.
 */
export declare const classifyRateLimit: (info: unknown) => BillingState;
/**
 * When the limit resets, in epoch milliseconds: the earliest of the plan
 * window's and the overage window's reset. The SDK reports Unix seconds.
 * Undefined when the report names no usable moment.
 */
export declare const resetOf: (info: unknown) => number | undefined;
/** A moment as the user's local time, to the minute. */
export declare const formatReset: (resetMs: number) => string;
/**
 * What a state does to a request. The one place the table lives.
 *
 * Every stop carries the harness's quota code. Its default retry policy does not
 * retry it, and a retry here could bill again, which is the reason this is not
 * `RATE_LIMIT`: that code is retried up to five times, each retry starting a CLI
 * child.
 *
 * @param resetMs - from {@link resetOf}; undefined prints as "not reported".
 */
export declare const decide: (state: BillingState, allowExtraUsage: boolean, resetMs: number | undefined) => BillingVerdict;
/** Whether an SDK message is the out-of-extra-usage refusal. */
export declare const isOutOfExtraUsage: (message: unknown) => boolean;
/** The error for the refusal. It names no reset: the refusal does not carry one. */
export declare const OUT_OF_EXTRA_USAGE_MESSAGE: string;
//# sourceMappingURL=billing.d.ts.map