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
/**
 * Whether a request goes on, and if not, the error the harness is given.
 * `refusal` is what a later call is told while the stop holds: no request ran
 * for it, so it must not describe the one that did.
 */
export type BillingVerdict = {
    readonly stop: false;
} | {
    readonly stop: true;
    readonly code: string;
    readonly message: string;
    readonly refusal: string;
};
/**
 * The state a `rate_limit_info` report puts the account in.
 *
 * The CLI bundled with SDK 0.2.141 reports a request Extra Usage pays for as an
 * `allowed` window whose `rateLimitType` claims `overage`, with `isUsingOverage`
 * false; a request the plan serves claims the window it used (`five_hour`). So
 * the claim is what shows the bill there. SDK 0.3.336 declares `overageInUse`,
 * which its CLI sets from the server's `overage-in-use` header; it is read too.
 * A flag counts only as a literal `true`, so a stringly one is not evidence of
 * a charge. A plain `allowed` report with Extra Usage merely switched on is
 * `plan`: users who only have it enabled are not blocked. The claim
 * `seven_day_overage_included` names an allowance the plan includes, not the
 * Extra Usage pool, so it classifies like the other plan windows.
 */
export declare const classifyRateLimit: (info: unknown) => BillingState;
/**
 * When the limit resets, in epoch milliseconds. The SDK reports Unix seconds.
 * The plan window's reset is the one that matters while Extra Usage can still
 * be drawn on, since that window stays closed until it resets; the overage
 * window's reset stands in only when the plan's is absent. Once Extra Usage is
 * rejected both pools are out, so the earlier reset is when anything can run.
 * Undefined when the report names no usable moment.
 */
export declare const resetOf: (info: unknown) => number | undefined;
/**
 * The model family a rate-limit window belongs to, when it belongs to one: the
 * SDK names the weekly windows per model, and the CLI labels the included
 * `seven_day_overage_included` allowance "Fable limit". Every other window is
 * account-wide.
 *
 * The allowance scopes a stop to Fable only when that window itself was
 * rejected. The CLI also relabels a report for a request Extra Usage pays for
 * with the first window past a threshold, so under any other status the label
 * does not say the allowance closed, and a stop holds every model.
 */
export declare const windowModelOf: (info: unknown) => "opus" | "sonnet" | "fable" | undefined;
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