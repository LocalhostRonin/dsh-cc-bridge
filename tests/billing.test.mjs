/**
 * The billing guard's pure half: which state a rate-limit report puts the
 * account in, what that state does to a request, and which result text is the
 * out-of-extra-usage refusal. The adapter tests drive the same rules through
 * the CLI's message stream.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QUOTA_EXCEEDED_CODE, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as billing from '../src/billing.ts'

const { classifyRateLimit, decide, formatReset, isOutOfExtraUsage, resetOf } = billing

const PLAN_RESET = 1_800_000_000
const OVERAGE_RESET = 1_800_500_000

/** The reset in the objects below, which are the ones CLI 2.1.141 builds. */
const SHAPE_RESET = 1_796_342_267

/**
 * The rows CLI 2.1.336 (SDK 0.3.336) adds. Its `rateLimitType` is the response's
 * representative claim passed through, and it labels `seven_day_overage_included`
 * "Fable limit" beside the 5-hour, weekly, Opus and Sonnet windows: an allowance
 * the plan includes, whose exhaustion is the `model_requires_usage_credits`
 * refusal. Extra Usage pays only when the CLI says so (`overageInUse` from the
 * `overage-in-use` header, `isUsingOverage` for a rejected window with overage
 * allowed, an `overage` claim), never because of this claim alone. Shapes are
 * built from the CLI's field set, not captured live.
 */
const ALLOWANCE = 'seven_day_overage_included'
const ALLOWANCE_CLASSIFICATIONS = [
  ['2.1.336, a request served inside the included allowance', { status: 'allowed', resetsAt: SHAPE_RESET, rateLimitType: ALLOWANCE, overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false, unifiedRateLimitFallbackAvailable: false }, 'plan'],
  ['2.1.336, inside the included allowance with Extra Usage switched on', { status: 'allowed', resetsAt: SHAPE_RESET, rateLimitType: ALLOWANCE, overageStatus: 'allowed', isUsingOverage: false }, 'plan'],
  ['2.1.336, a warning on the included allowance', { status: 'allowed_warning', resetsAt: SHAPE_RESET, rateLimitType: ALLOWANCE, utilization: 0.85, surpassedThreshold: 0.75, isUsingOverage: false }, 'warn'],
  ['2.1.336, the server says overage is in use beside the allowance claim', { status: 'allowed', resetsAt: SHAPE_RESET, rateLimitType: ALLOWANCE, overageInUse: true, isUsingOverage: false }, 'billed'],
  ['2.1.336, allowance used up, overage allowed, so it is served from Extra Usage', { status: 'rejected', resetsAt: SHAPE_RESET, rateLimitType: ALLOWANCE, overageStatus: 'allowed', isUsingOverage: true }, 'billed'],
  ['2.1.336, allowance used up, overage allowed, flag not set', { status: 'rejected', resetsAt: SHAPE_RESET, rateLimitType: ALLOWANCE, overageStatus: 'allowed', isUsingOverage: false }, 'would-bill'],
  ['2.1.336, allowance used up, Extra Usage disabled by the org', { status: 'rejected', resetsAt: SHAPE_RESET, rateLimitType: ALLOWANCE, overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false }, 'exhausted'],
  ['2.1.336, the model_requires_usage_credits refusal record: allowance claim, no overage status', { status: 'rejected', resetsAt: SHAPE_RESET, rateLimitType: ALLOWANCE, isUsingOverage: false, overageDisabledReason: 'out_of_credits', unifiedRateLimitFallbackAvailable: false }, 'exhausted'],
  ['2.1.336, the per-window readings it adds change nothing', { status: 'allowed', resetsAt: SHAPE_RESET, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: SHAPE_RESET }, seven_day_overage_included: { utilization: 0.4, resetsAt: SHAPE_RESET } }, overageEnabled: true, isUsingOverage: false }, 'plan'],
]

/**
 * Each row is a rate-limit report as the SDK delivers it. `overageInUse` is not
 * in the type SDK 0.2.141 declares, and the CLI bundled with it never emits it
 * (SDK 0.3.336 declares and sends it). What the 2.1.141 CLI does send for a
 * request Extra Usage pays for is an allowed window that claims
 * `rateLimitType: 'overage'` with `isUsingOverage` false, and a free request
 * claims the window it used (`five_hour`), so the claim is what tells them
 * apart. The rows named for the CLI are its objects verbatim.
 */
const CLASSIFICATIONS = [
  ['a plain allowed window', { status: 'allowed' }, 'plan'],
  ['allowed with Extra Usage merely switched on', { status: 'allowed', overageStatus: 'allowed', resetsAt: PLAN_RESET }, 'plan'],
  ['allowed, overage not provisioned', { status: 'allowed', overageStatus: 'rejected', overageDisabledReason: 'overage_not_provisioned' }, 'plan'],
  ['a warning on the plan window', { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9, surpassedThreshold: 0.9 }, 'warn'],
  ['a warning with Extra Usage switched on', { status: 'allowed_warning', overageStatus: 'allowed' }, 'warn'],
  ['the CLI says it is using overage, window allowed', { status: 'allowed', isUsingOverage: true }, 'billed'],
  ['the CLI says it is using overage, window rejected', { status: 'rejected', isUsingOverage: true, overageStatus: 'allowed', resetsAt: PLAN_RESET }, 'billed'],
  ['an overage warning while it is in use', { status: 'allowed_warning', isUsingOverage: true, overageStatus: 'allowed_warning' }, 'billed'],
  ['overageInUse beside a window the plan serves', { status: 'allowed', rateLimitType: 'five_hour', overageInUse: true, isUsingOverage: false }, 'billed'],
  ['an allowed window claiming overage, nothing else said', { status: 'allowed', rateLimitType: 'overage' }, 'billed'],
  ['overageInUse beside a rejected window', { status: 'rejected', overageInUse: true }, 'billed'],
  ['rejected while Extra Usage is allowed', { status: 'rejected', overageStatus: 'allowed', resetsAt: PLAN_RESET }, 'would-bill'],
  ['rejected while Extra Usage is at its warning level', { status: 'rejected', overageStatus: 'allowed_warning' }, 'would-bill'],
  ['rejected, Extra Usage out of credits', { status: 'rejected', overageStatus: 'rejected', overageDisabledReason: 'out_of_credits', resetsAt: PLAN_RESET }, 'exhausted'],
  ['rejected, Extra Usage disabled by the org', { status: 'rejected', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled' }, 'exhausted'],
  // A 429 is the plan's limit only when the CLI names the window or the overage state. One that names neither is a
  // temporary rate limit: CLI 2.1.354 words it "not your usage limit" and reports it as below, so the failed result
  // that follows decides, and dsh may retry it.
  ['2.1.354, a temporary 429 that names no limit', { status: 'rejected', isUsingOverage: false }, 'plan'],
  ['2.1.354, a temporary 429 that states only a reset time', { status: 'rejected', resetsAt: PLAN_RESET, isUsingOverage: false }, 'plan'],
  ['2.1.354, a limit that names its window and nothing about overage', { status: 'rejected', rateLimitType: 'five_hour', isUsingOverage: false }, 'exhausted'],
  ['2.1.354, a limit that states only the overage as rejected', { status: 'rejected', overageStatus: 'rejected', isUsingOverage: false }, 'exhausted'],
  ['2.1.354, a limit that states only why credits are off', { status: 'rejected', overageDisabledReason: 'out_of_credits', isUsingOverage: false }, 'exhausted'],
  ['2.1.354, a limit that states only when overage resets', { status: 'rejected', overageResetsAt: PLAN_RESET, isUsingOverage: false }, 'exhausted'],
  ['2.1.354, a refusal for missing usage credits, which names only its error code', { status: 'rejected', errorCode: 'credits_required', isUsingOverage: false }, 'exhausted'],
  ['2.1.354, a spend limit that names only its scope', { status: 'rejected', limitScope: 'service', isUsingOverage: false }, 'exhausted'],
  ['the CLI, plan control: allowed, claim five_hour, Extra Usage switched on', { status: 'allowed', resetsAt: SHAPE_RESET, unifiedRateLimitFallbackAvailable: false, rateLimitType: 'five_hour', overageStatus: 'allowed', isUsingOverage: false }, 'plan'],
  ['the CLI, allowed window with an overage claim', { status: 'allowed', resetsAt: SHAPE_RESET, unifiedRateLimitFallbackAvailable: false, rateLimitType: 'overage', overageStatus: 'allowed', isUsingOverage: false }, 'billed'],
  ['the CLI, overage claim with no overage-status header', { status: 'allowed', resetsAt: SHAPE_RESET, unifiedRateLimitFallbackAvailable: false, rateLimitType: 'overage', isUsingOverage: false }, 'billed'],
  ['the CLI, rejected window served from overage', { status: 'rejected', resetsAt: SHAPE_RESET, unifiedRateLimitFallbackAvailable: false, rateLimitType: 'five_hour', overageStatus: 'allowed', isUsingOverage: true }, 'billed'],
  ['the CLI, rejected window and overage out of credits', { status: 'rejected', resetsAt: SHAPE_RESET, unifiedRateLimitFallbackAvailable: false, rateLimitType: 'five_hour', overageStatus: 'rejected', overageDisabledReason: 'out_of_credits', isUsingOverage: false }, 'exhausted'],
  ['the CLI, rejected weekly window and overage disabled by the org', { status: 'rejected', resetsAt: SHAPE_RESET, unifiedRateLimitFallbackAvailable: false, rateLimitType: 'seven_day', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false }, 'exhausted'],
  ['the CLI, five-hour warning', { status: 'allowed_warning', resetsAt: SHAPE_RESET, rateLimitType: 'five_hour', utilization: 0.92, unifiedRateLimitFallbackAvailable: false, isUsingOverage: false, surpassedThreshold: 0.9 }, 'warn'],
  ['the CLI, overage warning', { status: 'allowed_warning', resetsAt: SHAPE_RESET, rateLimitType: 'overage', utilization: 0.8, unifiedRateLimitFallbackAvailable: false, isUsingOverage: false, surpassedThreshold: 0.75 }, 'warn'],
  ...ALLOWANCE_CLASSIFICATIONS,
]

for (const [name, info, expected] of CLASSIFICATIONS) {
  test(`classify: ${name} is ${expected}`, () => {
    assert.equal(classifyRateLimit(info), expected)
  })
}

test('classify: anything that is not a report reads as plan, and a non-boolean flag is not a bill', () => {
  for (const junk of [undefined, null, 'rejected', 7, [], {}, { status: 'bogus' }]) {
    assert.equal(classifyRateLimit(junk), 'plan', `read ${JSON.stringify(junk)} as a limit`)
  }
  // Billing is claimed only on a literal true; a stringly flag is not evidence of a charge.
  assert.equal(classifyRateLimit({ status: 'allowed', overageInUse: 'true' }), 'plan')
  assert.equal(classifyRateLimit({ status: 'allowed', isUsingOverage: 1 }), 'plan')
})

test('resetOf: seconds in, milliseconds out, and the plan window\'s reset while Extra Usage is not rejected', () => {
  assert.equal(resetOf({ resetsAt: PLAN_RESET }), PLAN_RESET * 1000)
  assert.equal(resetOf({ overageResetsAt: OVERAGE_RESET }), OVERAGE_RESET * 1000, 'the overage reset stands in only when the plan reset is absent')
  // The overage window resets first, but the plan window is what stays rejected until its own reset.
  for (const overageStatus of [undefined, 'allowed', 'allowed_warning']) {
    const info = { status: 'rejected', overageStatus, resetsAt: OVERAGE_RESET, overageResetsAt: PLAN_RESET }
    assert.equal(resetOf(info), OVERAGE_RESET * 1000, `overageStatus ${overageStatus} read the overage window's reset`)
  }
})

test('resetOf: with Extra Usage rejected both pools are out, so the earlier reset is when anything can run', () => {
  const rejected = { overageStatus: 'rejected' }
  assert.equal(resetOf({ ...rejected, resetsAt: OVERAGE_RESET, overageResetsAt: PLAN_RESET }), PLAN_RESET * 1000)
  assert.equal(resetOf({ ...rejected, resetsAt: PLAN_RESET, overageResetsAt: OVERAGE_RESET }), PLAN_RESET * 1000)
  assert.equal(resetOf({ ...rejected, overageResetsAt: OVERAGE_RESET }), OVERAGE_RESET * 1000)
  assert.equal(resetOf({ ...rejected, resetsAt: PLAN_RESET }), PLAN_RESET * 1000)
})

test('windowModelOf: a weekly window for one model names its family, every other window is account-wide', () => {
  assert.equal(billing.windowModelOf({ rateLimitType: 'seven_day_opus' }), 'opus')
  assert.equal(billing.windowModelOf({ rateLimitType: 'seven_day_sonnet' }), 'sonnet')
  assert.equal(billing.windowModelOf({ status: 'rejected', rateLimitType: 'seven_day_overage_included' }), 'fable', 'CLI 2.1.336 labels this window "Fable limit"')
  for (const info of [{ rateLimitType: 'seven_day' }, { rateLimitType: 'five_hour' }, { rateLimitType: 'overage' }, { rateLimitType: 'seven_day_other' }, { rateLimitType: 7 }, {}, undefined, null, 'seven_day_opus']) {
    assert.equal(billing.windowModelOf(info), undefined, `scoped ${JSON.stringify(info)} to a model`)
  }
})

// The first two are what CLI 2.1.336 emits for a request Extra Usage pays for when
// the Fable allowance is the first window past a threshold: it relabels the report
// with that window, so the label alone does not say the allowance closed.
test('windowModelOf: the Fable allowance scopes a stop to Fable only when that window itself was rejected', () => {
  const EU9 = { status: 'allowed_warning', rateLimitType: 'seven_day_overage_included', utilization: 0.8, isUsingOverage: false, overageInUse: true, surpassedThreshold: 0.75 }
  const EU6 = { status: 'allowed', rateLimitType: 'seven_day_overage_included', isUsingOverage: false, overageInUse: true }
  const EU4 = { status: 'rejected', rateLimitType: 'seven_day_overage_included', overageStatus: 'allowed', isUsingOverage: true }
  const X1 = { status: 'rejected', rateLimitType: 'seven_day_overage_included', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false }
  for (const info of [EU9, EU6, { rateLimitType: 'seven_day_overage_included' }, { status: 'allowed', rateLimitType: 'seven_day_overage_included' }]) {
    assert.equal(billing.windowModelOf(info), undefined, `scoped ${JSON.stringify(info)} to a model`)
  }
  for (const info of [EU4, X1]) assert.equal(billing.windowModelOf(info), 'fable', JSON.stringify(info))
})

test('resetOf: no usable moment is undefined, never NaN or zero', () => {
  for (const info of [undefined, null, {}, { resetsAt: 0 }, { resetsAt: -5 }, { resetsAt: '1800000000' }, { resetsAt: Number.NaN }]) {
    assert.equal(resetOf(info), undefined, `read a moment out of ${JSON.stringify(info)}`)
  }
  assert.equal(resetOf({ resetsAt: Number.NaN, overageResetsAt: OVERAGE_RESET }), OVERAGE_RESET * 1000)
})

/** [state, allowExtraUsage, whether the request is stopped]: the whole table. */
const TABLE = [
  ['plan', false, false], ['plan', true, false],
  ['warn', false, false], ['warn', true, false],
  ['would-bill', false, true], ['would-bill', true, false],
  ['billed', false, true], ['billed', true, false],
  ['exhausted', false, true], ['exhausted', true, true],
]

for (const [state, allow, stops] of TABLE) {
  test(`decide: ${state} with allowExtraUsage ${allow} ${stops ? 'stops the request' : 'continues'}`, () => {
    assert.equal(decide(state, allow, PLAN_RESET * 1000).stop, stops)
  })
}

test('every stop uses the harness quota code, which its default retry policy does not retry', () => {
  const retryable = resolveRetryPolicy(undefined, 'test').retryableCodes
  assert.ok(retryable.includes('RATE_LIMIT'), 'the premise: the code used before this guard is retried by default')
  for (const [state, allow, stops] of TABLE) {
    if (!stops) continue
    const verdict = decide(state, allow, PLAN_RESET * 1000)
    assert.equal(verdict.code, QUOTA_EXCEEDED_CODE, `${state} stopped with ${verdict.code}`)
    assert.ok(!retryable.includes(verdict.code), `${verdict.code} would be retried, and a retry could bill again`)
  }
})

test('a billed or would-bill stop says usage credits, the local reset time, and how to opt in', () => {
  for (const state of ['billed', 'would-bill']) {
    const { message } = decide(state, false, PLAN_RESET * 1000)
    assert.match(message, /usage credits/i, state)
    assert.ok(message.includes(formatReset(PLAN_RESET * 1000)), `${state} omits the reset time: ${message}`)
    assert.match(message, /allowExtraUsage: true/, state)
  }
  assert.match(decide('would-bill', false, PLAN_RESET * 1000).message, /nothing was billed/i)
})

test('a refusal says no request was started and nothing was billed for it, after any stop', () => {
  for (const state of ['billed', 'would-bill', 'exhausted']) {
    const { refusal } = decide(state, false, PLAN_RESET * 1000)
    assert.match(refusal, /No request was started/, state)
    assert.match(refusal, /nothing was billed/i, state)
    assert.ok(refusal.includes(formatReset(PLAN_RESET * 1000)), `${state} omits the reset time: ${refusal}`)
    // Both describe the request that ran, which this call is not.
    assert.doesNotMatch(refusal, /is paying for this request|was stopped/, `${state} says the refused call was billed or stopped: ${refusal}`)
  }
  assert.match(decide('billed', false, PLAN_RESET * 1000).refusal, /allowExtraUsage: true/)
  assert.match(decide('would-bill', false, PLAN_RESET * 1000).refusal, /allowExtraUsage: true/)
  assert.doesNotMatch(decide('exhausted', false, PLAN_RESET * 1000).refusal, /allowExtraUsage/)
  assert.match(decide('billed', false, undefined).refusal, /reset time was not reported/i)
})

test('an exhausted stop says nothing was billed and offers no opt-in that would not help', () => {
  const { message } = decide('exhausted', false, PLAN_RESET * 1000)
  assert.match(message, /plan limit/i)
  assert.match(message, /usage credits are off or empty/)
  assert.match(message, /nothing was billed/i)
  assert.ok(message.includes(formatReset(PLAN_RESET * 1000)), message)
  assert.doesNotMatch(message, /allowExtraUsage/)
})

test('a stop with no known reset says so instead of printing a bad date', () => {
  const { message } = decide('billed', false, undefined)
  assert.match(message, /reset time was not reported/i)
  assert.doesNotMatch(message, /Invalid Date|NaN|undefined/)
})

test('formatReset is the local time of the instant, to the minute', () => {
  const moment = PLAN_RESET * 1000
  assert.equal(
    formatReset(moment),
    `${new Date(moment).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} local time`,
  )
})

const RESULT = text => ({ type: 'result', subtype: 'success', is_error: true, api_error_status: 400, result: text })

test('out-of-extra-usage: the API refusal and the CLI wording both match on an error result', () => {
  assert.ok(isOutOfExtraUsage(RESULT("API Error: 400 You're out of extra usage. Add more at claude.ai/settings/usage and keep going.")))
  assert.ok(isOutOfExtraUsage(RESULT("You're out of extra usage · resets 6:30pm")))
  assert.ok(isOutOfExtraUsage(RESULT('You’re out of extra usage')), 'a typographic apostrophe')
  assert.ok(isOutOfExtraUsage({ ...RESULT("You're out of extra usage"), api_error_status: undefined }), 'without a status')
})

test('out-of-extra-usage: it never matches words the model said, a clean result, or another failure', () => {
  const phrase = "You're out of extra usage"
  assert.ok(!isOutOfExtraUsage({ ...RESULT(phrase), is_error: false }), 'a result that is not an error')
  assert.ok(!isOutOfExtraUsage({ type: 'assistant', message: { content: [{ type: 'text', text: phrase }] } }))
  assert.ok(!isOutOfExtraUsage({ type: 'stream_event', event: { delta: { text: phrase } } }))
  assert.ok(!isOutOfExtraUsage(RESULT(`I told them: ${phrase}.`)), 'the phrase inside a sentence')
  assert.ok(!isOutOfExtraUsage(RESULT('API Error: 429 Rate limited')))
  assert.ok(!isOutOfExtraUsage(RESULT("You've hit your session limit · resets 3pm")))
  assert.ok(!isOutOfExtraUsage(RESULT(undefined)))
  assert.ok(!isOutOfExtraUsage(RESULT(42)))
  assert.ok(!isOutOfExtraUsage(undefined))
  assert.ok(!isOutOfExtraUsage(null))
})
