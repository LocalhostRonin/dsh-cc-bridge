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

import { CONTEXT_WINDOW_EXCEEDED_CODE, QUOTA_EXCEEDED_CODE, isContextWindowExceededError, isQuotaExceededError } from '@deepseek-ai/dsh-llm'

/** The harness error a failed result maps to. `status` is an HTTP status from 400 to 599 when the CLI gave one. */
export interface ResultFailure {
  code: string
  status?: number
  message: string
}

const AUTH_CODE = 'AUTH'
const UNKNOWN_CODE = 'UNKNOWN'

/** The longest stretch of the CLI's own text a message keeps. */
const DETAIL_LIMIT = 400

/** CLI 2.1.336 words a usage-credit refusal as "<Model> requires usage credits", "You're out of usage credits" or "Your org is out of usage"; a repeat of any of them cannot help. */
const QUOTA_WORDS = /\bhit your\b.{0,40}\blimit\b|\busage limit reached\b|\bcredit balance is too low\b|\bout of (?:extra )?usage\b|\brequires usage credits\b/i
const CONTEXT_WORDS = /\bprompt is too long\b|\breached its context window limit\b/i
const AUTH_WORDS = /\binvalid api key\b|\boauth token\b|\/login\b|\bnot logged in\b|\bauthentication required\b|\binvalid auth token\b/i
const OVERLOAD_WORDS = /\boverloaded\b/i
const STATUS_IN_TEXT = /^API Error: (\d{3})\b/

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

/** The CLI's own words: `result` when it gave one, otherwise the `errors` it listed. */
const textOf = (result: Record<string, unknown>): string => {
  if (typeof result['result'] === 'string' && result['result'].trim() !== '') return result['result'].trim()
  const errors = Array.isArray(result['errors']) ? result['errors'].filter(item => typeof item === 'string') : []
  return errors.join('; ').trim()
}

const isHttpError = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599

/** The status the CLI reported, or the one its text states. */
const statusOf = (result: Record<string, unknown>, text: string): number | undefined => {
  if (isHttpError(result['api_error_status'])) return result['api_error_status']
  const stated = STATUS_IN_TEXT.exec(text)?.[1]
  return stated !== undefined && isHttpError(Number(stated)) ? Number(stated) : undefined
}

/** The code and the sentence that says what happened and whether it will be tried again. First match wins. */
const classify = (result: Record<string, unknown>, text: string, status: number | undefined): { code: string; lead: string } => {
  if (status === 402 || isQuotaExceededError(text) || QUOTA_WORDS.test(text)) {
    return { code: QUOTA_EXCEEDED_CODE, lead: 'Claude Code stopped on a usage or credit limit, and the request was not retried because a retry could bill' }
  }
  if (result['terminal_reason'] === 'prompt_too_long' || CONTEXT_WORDS.test(text) || isContextWindowExceededError(text)) {
    return { code: CONTEXT_WINDOW_EXCEEDED_CODE, lead: "Claude Code reports the conversation does not fit the model's context window" }
  }
  if (status === 401 || status === 403 || AUTH_WORDS.test(text)) {
    return { code: AUTH_CODE, lead: 'Claude Code could not authenticate' }
  }
  if (status === 429) {
    return { code: UNKNOWN_CODE, lead: "Claude's API rate limited the request, and the bridge does not retry it" }
  }
  if ((status !== undefined && status >= 500) || OVERLOAD_WORDS.test(text)) {
    return { code: UNKNOWN_CODE, lead: "Claude's API was overloaded or failing, and the bridge does not retry it" }
  }
  const subtype = result['subtype']
  return {
    code: UNKNOWN_CODE,
    lead: typeof subtype === 'string' && subtype !== 'success'
      ? `Claude Code stopped the query with ${subtype}`
      : 'Claude Code ended the query with an error',
  }
}

/**
 * Whether an SDK message is a failed result, and if so the error it maps to.
 * Any `result` that is not a success, or whose `is_error` is set, is a failure.
 *
 * @param message - one message from the CLI's stream.
 * @returns the failure, or `undefined` for anything else.
 */
export const errorResultOf = (message: unknown): ResultFailure | undefined => {
  const result = record(message)
  if (result?.['type'] !== 'result') return undefined
  const subtype = result['subtype']
  if (result['is_error'] !== true && !(typeof subtype === 'string' && subtype !== 'success')) return undefined

  const text = textOf(result)
  const status = statusOf(result, text)
  const { code, lead } = classify(result, text, status)
  const detail = text === '' ? 'the CLI gave no detail' : text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}…` : text
  return {
    code,
    ...status === undefined ? {} : { status },
    message: `${lead}${status === undefined ? '' : ` (HTTP ${status})`}: ${detail}`,
  }
}
