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

import { QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'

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
export type BillingState = 'plan' | 'warn' | 'would-bill' | 'billed' | 'exhausted'

/** Whether a request goes on, and if not, the error the harness is given. */
export type BillingVerdict =
  | { readonly stop: false }
  | { readonly stop: true; readonly code: string; readonly message: string }

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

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
export const classifyRateLimit = (info: unknown): BillingState => {
  const report = record(info)
  if (report === undefined) return 'plan'
  if (report['isUsingOverage'] === true || report['overageInUse'] === true) return 'billed'
  if (report['status'] === 'rejected') {
    const overage = report['overageStatus']
    return overage === 'allowed' || overage === 'allowed_warning' ? 'would-bill' : 'exhausted'
  }
  return report['status'] === 'allowed_warning' ? 'warn' : 'plan'
}

/**
 * When the limit resets, in epoch milliseconds: the earliest of the plan
 * window's and the overage window's reset. The SDK reports Unix seconds.
 * Undefined when the report names no usable moment.
 */
export const resetOf = (info: unknown): number | undefined => {
  const report = record(info)
  if (report === undefined) return undefined
  const moments = [report['resetsAt'], report['overageResetsAt']]
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0)
    .map(seconds => seconds * 1000)
  return moments.length === 0 ? undefined : Math.min(...moments)
}

/** A moment as the user's local time, to the minute. */
export const formatReset = (resetMs: number): string =>
  `${new Date(resetMs).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} local time`

const OPT_IN = 'To allow Extra Usage, set allowExtraUsage: true in the claude-bridge config.'

const CONTINUE: BillingVerdict = { stop: false }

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
export const decide = (
  state: BillingState, allowExtraUsage: boolean, resetMs: number | undefined,
): BillingVerdict => {
  const resets = resetMs === undefined
    ? 'The reset time was not reported.'
    : `The plan resets ${formatReset(resetMs)}.`
  const stop = (message: string): BillingVerdict => ({ stop: true, code: QUOTA_EXCEEDED_CODE, message })

  switch (state) {
    case 'plan':
    case 'warn':
      return CONTINUE
    case 'billed':
      return allowExtraUsage ? CONTINUE : stop(
        `Extra Usage is paying for this request instead of your plan, so it was stopped and will not be retried. ${resets} ${OPT_IN}`)
    case 'would-bill':
      return allowExtraUsage ? CONTINUE : stop(
        `Your plan limit is reached and Extra Usage is on, so this request would bill Extra Usage. It was stopped and will not be retried; nothing was billed. ${resets} ${OPT_IN}`)
    case 'exhausted':
      // No opt-in line: there is no Extra Usage to allow, so it would not help.
      return stop(
        `Your plan limit is reached and Extra Usage is off or empty, so nothing was billed. This request was stopped and will not be retried. ${resets}`)
  }
}

/**
 * Anthropic's refusal for an account with no Extra Usage left. It arrives as a
 * success-shaped `result` with `is_error` set, and the text is either the API's
 * own (`API Error: 400 You're out of extra usage. ...`) or the CLI's
 * (`You're out of extra usage · resets ...`). Anchored at the start so words a
 * model says, which never ride on an error result, cannot match.
 */
const OUT_OF_EXTRA_USAGE = /^(?:API Error: \d{3}\s+)?You['’]re out of extra usage\b/

/** Whether an SDK message is the out-of-extra-usage refusal. */
export const isOutOfExtraUsage = (message: unknown): boolean => {
  const value = record(message)
  return value?.['type'] === 'result'
    && value['is_error'] === true
    && typeof value['result'] === 'string'
    && OUT_OF_EXTRA_USAGE.test(value['result'])
}

/** The error for the refusal. It names no reset: the refusal does not carry one. */
export const OUT_OF_EXTRA_USAGE_MESSAGE =
  'Claude refused the request with "You\'re out of extra usage" (HTTP 400). '
  + 'That normally means your plan limit is reached and Extra Usage is off or empty. '
  + 'This request was not billed and will not be retried. '
  + 'If your plan limit is not reached, Anthropic may be treating the request as third-party use.'
