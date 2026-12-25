
import { QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'

export type BillingState = 'plan' | 'warn' | 'would-bill' | 'billed' | 'exhausted'

export type BillingVerdict =
  | { readonly stop: false }
  | { readonly stop: true; readonly code: typeof QUOTA_EXCEEDED_CODE; readonly message: string; readonly refusal: string }

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

const LIMIT_FIELDS = [
  'rateLimitType', 'overageStatus', 'overageDisabledReason', 'overageResetsAt', 'errorCode', 'limitScope',
] as const

export const classifyRateLimit = (info: unknown): BillingState => {
  const report = record(info)
  if (report === undefined) return 'plan'
  if (report['isUsingOverage'] === true || report['overageInUse'] === true) return 'billed'
  if (report['status'] === 'allowed' && report['rateLimitType'] === 'overage') return 'billed'
  if (report['status'] === 'rejected') {
    if (LIMIT_FIELDS.every(field => report[field] === undefined)) return 'plan'
    const overage = report['overageStatus']
    return overage === 'allowed' || overage === 'allowed_warning' ? 'would-bill' : 'exhausted'
  }
  return report['status'] === 'allowed_warning' ? 'warn' : 'plan'
}

export const resetOf = (info: unknown): number | undefined => {
  const report = record(info)
  if (report === undefined) return undefined
  const moment = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : undefined
  const plan = moment(report['resetsAt'])
  const overage = moment(report['overageResetsAt'])
  if (plan === undefined) return overage
  return report['overageStatus'] === 'rejected' && overage !== undefined ? Math.min(plan, overage) : plan
}

export const windowModelOf = (info: unknown): 'opus' | 'sonnet' | 'fable' | undefined => {
  const report = record(info)
  switch (report?.['rateLimitType']) {
    case 'seven_day_opus': return 'opus'
    case 'seven_day_sonnet': return 'sonnet'
    case 'seven_day_overage_included': return report['status'] === 'rejected' ? 'fable' : undefined
    default: return undefined
  }
}

export const formatReset = (resetMs: number): string =>
  `${new Date(resetMs).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} local time`

const OPT_IN = 'To allow usage credits, set allowExtraUsage: true in the claude-bridge config.'

const CONTINUE: BillingVerdict = { stop: false }

export const decide = (
  state: BillingState, allowExtraUsage: boolean, resetMs: number | undefined,
): BillingVerdict => {
  const resets = resetMs === undefined
    ? 'The reset time was not reported.'
    : `The plan resets ${formatReset(resetMs)}.`
  const stop = (message: string, refusal: string): BillingVerdict =>
    ({ stop: true, code: QUOTA_EXCEEDED_CODE, message, refusal })
  const unsent = 'No request was started and nothing was billed for this one.'

  switch (state) {
    case 'plan':
    case 'warn':
      return CONTINUE
    case 'billed':
      return allowExtraUsage ? CONTINUE : stop(
        `Usage credits are paying for this request instead of your plan, so it was stopped and will not be retried. ${resets} ${OPT_IN}`,
        `The last request was being paid by usage credits instead of your plan, so new requests are refused. ${unsent} ${resets} ${OPT_IN}`)
    case 'would-bill':
      return allowExtraUsage ? CONTINUE : stop(
        `Your plan limit is reached and usage credits are on, so this request would bill usage credits. It was stopped and will not be retried; nothing was billed. ${resets} ${OPT_IN}`,
        `Your plan limit is reached and usage credits are on, so a new request would bill usage credits. ${unsent} ${resets} ${OPT_IN}`)
    case 'exhausted':
      return stop(
        `Your plan limit is reached and usage credits are off or empty, so nothing was billed. This request was stopped and will not be retried. ${resets}`,
        `Your plan limit is reached and usage credits are off or empty. ${unsent} ${resets}`)
  }
}

const OUT_OF_EXTRA_USAGE = /^(?:API Error: \d{3}\s+)?You['’]re out of extra usage\b/

export const isOutOfExtraUsage = (message: unknown): boolean => {
  const value = record(message)
  return value?.['type'] === 'result'
    && value['is_error'] === true
    && typeof value['result'] === 'string'
    && OUT_OF_EXTRA_USAGE.test(value['result'])
}

export const OUT_OF_EXTRA_USAGE_MESSAGE =
  'Claude refused the request with "You\'re out of extra usage" (HTTP 400). '
  + 'That normally means your plan limit is reached and usage credits (formerly Extra Usage) are off or empty. '
  + 'This request was not billed and will not be retried. '
  + 'If your plan limit is not reached, Anthropic may be treating the request as third-party use.'
