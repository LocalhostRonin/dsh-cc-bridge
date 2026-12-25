/**
 * How a CLI error result becomes an error: the pure mapping from the result
 * message to a harness code, a status and a message. The adapter tests drive
 * the same rules through the CLI's message stream.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LlmError, QUOTA_EXCEEDED_CODE, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { errorResultOf } from '../src/failure.ts'

const RETRYABLE = resolveRetryPolicy(undefined, 'test').retryableCodes

/** The CLI's 403 for an organization that turned Claude subscription access off; its advice is its own. */
const ORG_DISABLED = 'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access'

/** How the CLI ends a call whose API request failed: a success-shaped result with `is_error` set. */
const failedResult = (result, status, extra = {}) => ({
  type: 'result', subtype: 'success', is_error: true, api_error_status: status, result, ...extra,
})

/** How the CLI ends a query that stopped for its own reasons: an error subtype carrying `errors`. */
const stoppedResult = (subtype, errors = [], extra = {}) => ({
  type: 'result', subtype, is_error: true, errors, ...extra,
})

/**
 * Each row is a result as the CLI streams it, the code the harness is given and
 * the status the error carries. The codes are the ones dsh's own provider gives
 * the same statuses (429 RATE_LIMIT, 5xx or overload SERVER, 400
 * INVALID_REQUEST), so that dsh's retry policy, which reads the code alone,
 * treats a Claude failure as it treats its own. An exhausted plan or credit
 * stays QUOTA, which that policy does not run again. The texts are the CLI's own
 * strings, read from the binary bundled with SDK 0.2.141 and from the installed
 * 2.1.336 where a row says so, or measured from 2.1.354 against a local API.
 */
const TRANSIENT = [
  ['a 429 rate limit', failedResult('API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}', 429), 'RATE_LIMIT', 429],
  ['a 429 capacity rejection', failedResult('Request rejected (429) · this may be a temporary capacity issue', 429), 'RATE_LIMIT', 429],
  ['a 429 that says it is not the usage limit', failedResult('The server is temporarily limiting requests (not your usage limit) · Rate limited', 429), 'RATE_LIMIT', 429],
  ['a 429 after 2.1.354 used up its own retries', failedResult("API Error: Server is temporarily limiting requests (not your usage limit) · This request would exceed your account's rate limit. Please try again later.", 429), 'RATE_LIMIT', 429],
  ['a 529 overload', failedResult('API Error: Repeated 529 Overloaded errors · check status.anthropic.com', 529), 'SERVER', 529],
  ['a 529 overload as 2.1.354 words it', failedResult('API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.', 529), 'SERVER', 529],
  ['an overload with no status field', failedResult('API Error: Repeated 529 Overloaded errors', null), 'SERVER', undefined],
  ['a 500', failedResult('API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', 500), 'SERVER', 500],
  ['a 503', failedResult('API Error: 503 Service Unavailable', 503), 'SERVER', 503],
  ['a 502 stated only in the text', failedResult('API Error: 502 Bad Gateway', undefined), 'SERVER', 502],
  // Read from 2.1.354 against a local API: it puts the error code the API sent on the result.
  ["a gateway's refusal when its spend check failed", failedResult('API Error: Server is temporarily limiting requests (not your usage limit) · spend limit unavailable', 429), 'RATE_LIMIT', 429],
  ['a 429 whose error code is a ramp limit', failedResult("API Error: Server is temporarily limiting requests (not your usage limit) · This request would exceed the ramp limit for claude-sonnet-5-6.", 429, { api_error_code: 'ramp_limit_exceeded' }), 'RATE_LIMIT', 429],
]

const FINAL = [
  // A repeat cannot help, or could bill.
  ['an exhausted usage limit', failedResult("You've hit your weekly limit · resets 3pm (UTC)", 429), QUOTA_EXCEEDED_CODE, 429],
  ['an exhausted usage limit under an auth status, where quota is read before auth', failedResult("You've hit your weekly limit · resets 3pm (UTC)", 403), QUOTA_EXCEEDED_CODE, 403],
  ['a credit balance too low under an auth status', failedResult('Credit balance is too low', 401), QUOTA_EXCEEDED_CODE, 401],
  ['a usage limit reached', failedResult('Claude AI usage limit reached|1796342267', 429), QUOTA_EXCEEDED_CODE, 429],
  ['a credit balance too low', failedResult('Credit balance is too low', 402), QUOTA_EXCEEDED_CODE, 402],
  // CLI 2.1.336 words a usage-credit refusal its own way. These are the strings it builds for a model that runs on usage credits, so a repeat cannot help.
  ['a model that requires usage credits (2.1.336 only)', failedResult('Fable 5 requires usage credits. Run /usage-credits to continue or switch models with /model.', 429), QUOTA_EXCEEDED_CODE, 429],
  ['out of usage credits (2.1.336 only)', failedResult("You're out of usage credits. /model to switch models.", 429), QUOTA_EXCEEDED_CODE, 429],
  ['an org out of usage credits (2.1.336 only)', failedResult('Your org is out of usage · add funds to continue', 429), QUOTA_EXCEEDED_CODE, 429],
  ['out of extra usage inside an error subtype, off the billing path', stoppedResult('error_during_execution', ["You're out of extra usage · resets 3pm"]), QUOTA_EXCEEDED_CODE, undefined],
  ['out of extra usage under a retryable status', failedResult("API Error: 429 You're out of extra usage. Add more at claude.ai/settings/usage", 429), QUOTA_EXCEEDED_CODE, 429],
  // Read from 2.1.354 against a local API: it sends a 1M request whose credits are missing once, and words the refusal this way.
  ['a 1M context window that needs usage credits', failedResult('API Error: Usage credits required for 1M context · turn on usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message (they take effect in a new session)', 429), QUOTA_EXCEEDED_CODE, 429],
  // Anthropic's rate-limit docs give these spend-limit messages: a tier's cap is a 429, a limit the account set is a
  // 400, and one on the Claude Code workspace can be a 429.
  ["a usage tier's monthly spend cap", failedResult("API Error: Server is temporarily limiting requests (not your usage limit) · You have reached your API usage limits: your organization has crossed its monthly API usage threshold, set based on your organization's API tier. You will regain access on 2027-01-01 at 00:00 UTC.", 429), QUOTA_EXCEEDED_CODE, 429],
  ['a spend limit the account set', failedResult('API Error: 400 You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.', 400), QUOTA_EXCEEDED_CODE, 400],
  ['a workspace spend limit reported as a 429', failedResult('API Error: Server is temporarily limiting requests (not your usage limit) · You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.', 429), QUOTA_EXCEEDED_CODE, 429],
  ['a prompt that is too long', failedResult('Prompt is too long', 400, { terminal_reason: 'prompt_too_long' }), 'CONTEXT_WINDOW_EXCEEDED', 400],
  ['a prompt too long, stated only in the text', failedResult('API Error: 400 {"error":{"message":"prompt is too long: 213000 tokens > 200000 maximum"}}', 400), 'CONTEXT_WINDOW_EXCEEDED', 400],
  ['a prompt too long, stated only by the typed terminal reason', failedResult('API Error: 400 bad request', 400, { terminal_reason: 'prompt_too_long' }), 'CONTEXT_WINDOW_EXCEEDED', 400],
  ['the model reaching its context window limit, which compaction can recover (2.1.141 and 2.1.336)', failedResult('API Error: The model has reached its context window limit.', null), 'CONTEXT_WINDOW_EXCEEDED', undefined],
  ['an output token maximum, which compaction cannot recover', failedResult("API Error: Claude's response exceeded the 32000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.", null), 'UNKNOWN', undefined],
  ['autocompact thrashing, which names the context window but is not a limit hit', failedResult('Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row. A file being read or a tool output is likely too large for the context window.', null), 'UNKNOWN', undefined],
  ['an invalid key', failedResult('Invalid API key · Please run /login', 401), 'AUTH', 401],
  ['an auth failure known by status alone', failedResult('API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', 401), 'AUTH', 401],
  ['an org-disabled subscription, a 403 with no auth wording', failedResult(ORG_DISABLED, 403), 'AUTH', 403],
  ['not logged in, as 2.1.336 words it (2.1.336 only)', failedResult('Not logged in · Run /status for details', null), 'AUTH', undefined],
  ['authentication required (2.1.336 only)', failedResult('Authentication required · Sign in again to continue', null), 'AUTH', undefined],
  ['an invalid auth token (2.1.336 only)', failedResult('Invalid auth token · Fix external auth token', null), 'AUTH', undefined],
  ['a revoked token', failedResult('OAuth token has been revoked · Please run /login', 403), 'AUTH', 403],
  ['a rejected request', failedResult('API Error: 400 {"error":{"type":"invalid_request_error","message":"messages.0: bad"}}', 400), 'INVALID_REQUEST', 400],
  ['a failure with no status and no known wording', failedResult('API Error: Request was aborted.', null), 'UNKNOWN', undefined],
  ['max turns', stoppedResult('error_max_turns', [], { terminal_reason: 'max_turns' }), 'UNKNOWN', undefined],
  ['an execution error', stoppedResult('error_during_execution', ['the child crashed']), 'UNKNOWN', undefined],
  ['a budget stop', stoppedResult('error_max_budget_usd'), 'UNKNOWN', undefined],
  ['structured output retries spent', stoppedResult('error_max_structured_output_retries'), 'UNKNOWN', undefined],
  // The CLI holds this wording as well as the usage-credits one.
  ['long context that needs extra usage', failedResult('Extra usage is required for long context requests.', 429), QUOTA_EXCEEDED_CODE, 429],
  // Read from 2.1.354 against a local API.
  ['a gateway spend limit', failedResult('API Error: Server is temporarily limiting requests (not your usage limit) · spend limit reached', 429), QUOTA_EXCEEDED_CODE, 429],
  ['a workspace usage limit the account set', failedResult('API Error: 400 You have reached your specified workspace usage limits.', 400), QUOTA_EXCEEDED_CODE, 400],
  ['missing credits that only the error code names', failedResult("API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later.", 429, { api_error_code: 'credits_required' }), QUOTA_EXCEEDED_CODE, 429],
  // The API sent each code with a message that names no usage limit.
  ['a spend limit that only its error code names, as a 429', failedResult("API Error: Server is temporarily limiting requests (not your usage limit) · This request would exceed your account's rate limit. Please try again later.", 429, { api_error_code: 'contract_spend_limit_reached' }), QUOTA_EXCEEDED_CODE, 429],
  ['a spend limit that only its error code names, as a 400', failedResult("API Error: 400 This request would exceed your account's rate limit. Please try again later.", 400, { api_error_code: 'enforced_spend_limit_reached' }), QUOTA_EXCEEDED_CODE, 400],
  ['a plan limit as 2.1.354 words it', failedResult("You've hit your 5-hour limit · resets 4:25am (UTC)", 429), QUOTA_EXCEEDED_CODE, 429],
  // The code a Claude gateway gives a user's own used-up cap, under an operator's own sentence.
  ['a spend limit that only the bare code names', failedResult("API Error: Server is temporarily limiting requests (not your usage limit) · Your Claude allowance for this month is used up. It comes back on January 1. Ask the platform team for more.", 429, { api_error_code: 'spend_limit_reached' }), QUOTA_EXCEEDED_CODE, 429],
  ['a gateway group budget that is used up', failedResult("API Error: Server is temporarily limiting requests (not your usage limit) · This request exceeds your group's budget. Ask your organization's admins to raise it, or try again after it resets on January 1 at 00:00 UTC.", 429), QUOTA_EXCEEDED_CODE, 429],
  // From Claude Code's error reference or its 2.1.354 binary; no probe produced these.
  ["a team's shared budget", failedResult("You've hit your team's shared budget · ask your admin to raise it at https://claude.ai/admin-settings/usage", 429), QUOTA_EXCEEDED_CODE, 429],
  ['usage credits that ran out during a response', failedResult('Usage credits ran out before the response was finished.', null), QUOTA_EXCEEDED_CODE, undefined],
  ['the short credit balance wording', failedResult('Credit balance too low · Add funds: https://platform.claude.com/settings/billing', 400), QUOTA_EXCEEDED_CODE, 400],
  ['usage paused for the organization', failedResult('Usage is paused for your organization. For help, please contact support.', 429), QUOTA_EXCEEDED_CODE, 429],
  ["an organization's usage credit cap", failedResult("Your organization's usage credit cap is reached for this period. Contact your admin to raise it.", 429), QUOTA_EXCEEDED_CODE, 429],
  ['a group usage limit of nothing', failedResult("Your group's usage limit is set to $0", 429), QUOTA_EXCEEDED_CODE, 429],
]

const CLASSES = [...TRANSIENT, ...FINAL]

for (const [name, message, code, status] of CLASSES) {
  test(`${name} maps to ${code}`, () => {
    const failure = errorResultOf(message)
    assert.ok(failure, 'an error result is an error')
    assert.equal(failure.code, code)
    assert.equal(failure.status, status)
    assert.ok(failure.message.length > 0)
    if (status !== undefined) assert.ok(failure.message.includes(String(status)), `names HTTP ${status}: ${failure.message}`)
    // The error must construct: a bad status would throw inside LlmError.
    assert.equal(new LlmError(failure.message, failure.code, failure.status === undefined ? undefined : { status: failure.status }).code, code)
  })
}

test('the default retry policy runs a rate limit or a server failure again, and nothing else', () => {
  for (const [name, message] of TRANSIENT) {
    const { code } = errorResultOf(message)
    assert.ok(RETRYABLE.includes(code), `${name}: ${code} is not retried by default`)
  }
  for (const [name, message] of FINAL) {
    const { code } = errorResultOf(message)
    assert.ok(!RETRYABLE.includes(code), `${name}: ${code} is retried by default`)
  }
})

test('a transient failure says neither that the CLI retried it nor that nothing will, since either can be untrue', () => {
  for (const [name, message] of TRANSIENT) {
    const { message: text } = errorResultOf(message)
    assert.doesNotMatch(text, /own retries|already retried|retries ran out|retries are spent|does not retry|not retried/i, `${name}: ${text}`)
  }
})

test('an auth failure adds no sign-in advice of its own, so an org-disabled 403 is not told to sign in', () => {
  const { message } = errorResultOf(failedResult(ORG_DISABLED, 403))
  assert.doesNotMatch(message, /sign in|\/login/i)
  assert.match(message, /ask your admin to enable access/)
})

test('an auth failure keeps the CLI\'s own advice', () => {
  assert.match(errorResultOf(failedResult('Not logged in · Please run /login', null)).message, /Please run \/login/)
})

test('the message carries the CLI\'s own text', () => {
  assert.match(errorResultOf(failedResult('Request rejected (429) · this may be a temporary capacity issue', 429)).message, /this may be a temporary capacity issue/)
  assert.match(errorResultOf(stoppedResult('error_during_execution', ['the child crashed', 'second line'])).message, /the child crashed.*second line/s)
  assert.match(errorResultOf(stoppedResult('error_max_turns')).message, /error_max_turns/)
})

test('a failure with no text still says something', () => {
  for (const message of [failedResult('', 500), failedResult(undefined, null), stoppedResult('error_during_execution', [])]) {
    assert.ok(errorResultOf(message).message.length > 20)
  }
})

test('a long CLI text is cut to a sensible length, keeping its start', () => {
  const text = `API Error: 500 ${'x'.repeat(5000)}`
  const { message } = errorResultOf(failedResult(text, 500))
  assert.ok(message.length < 800, `${message.length} characters`)
  assert.ok(message.includes('API Error: 500 xxx'))
  assert.match(message, /…/)
})

test('a result that did not fail is not an error, whatever words it carries', () => {
  const said = "You're out of extra usage"
  const quiet = [
    { type: 'result', subtype: 'success', is_error: false, result: 'done' },
    { type: 'result', subtype: 'success', result: 'done' },
    { type: 'result', subtype: 'success', is_error: false, result: said, api_error_status: 429 },
    { type: 'stream_event', event: { type: 'message_stop' } },
    { type: 'assistant', error: 'rate_limit' },
    { type: 'system', subtype: 'api_retry', error_status: 529 },
    undefined, null, 'result', 7, [],
  ]
  for (const message of quiet) assert.equal(errorResultOf(message), undefined, JSON.stringify(message))
})

test('an error subtype is an error even when the CLI leaves is_error unset', () => {
  assert.equal(errorResultOf({ type: 'result', subtype: 'error_max_turns', errors: [] })?.code, 'UNKNOWN')
})

test('a status outside the HTTP error range is not passed on', () => {
  for (const status of [0, 200, 600, 12.5, '429', NaN]) {
    const failure = errorResultOf(failedResult('something failed', status))
    assert.equal(failure.status, undefined, String(status))
    assert.equal(failure.code, 'UNKNOWN')
  }
})
