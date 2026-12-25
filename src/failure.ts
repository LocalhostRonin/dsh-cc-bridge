
import { CONTEXT_WINDOW_EXCEEDED_CODE, QUOTA_EXCEEDED_CODE, isContextWindowExceededError, isQuotaExceededError } from '@deepseek-ai/dsh-llm'

const AUTH_CODE = 'AUTH'
const RATE_LIMIT_CODE = 'RATE_LIMIT'
const SERVER_CODE = 'SERVER'
const INVALID_REQUEST_CODE = 'INVALID_REQUEST'
const UNKNOWN_CODE = 'UNKNOWN'

export interface ResultFailure {
  code:
    | typeof QUOTA_EXCEEDED_CODE | typeof CONTEXT_WINDOW_EXCEEDED_CODE | typeof AUTH_CODE
    | typeof RATE_LIMIT_CODE | typeof SERVER_CODE | typeof INVALID_REQUEST_CODE | typeof UNKNOWN_CODE
  status?: number
  message: string
}

export const isRetried = (code: string): boolean => code === RATE_LIMIT_CODE || code === SERVER_CODE

const DETAIL_LIMIT = 400

const QUOTA_WORDS = /\bhit your\b.{0,40}\b(?:limit|budget)\b|\busage limit reached\b|\bcredit balance (?:is )?too low\b|\bout of (?:extra )?usage\b|\brequires usage credits\b|\b(?:usage credits|extra usage) (?:is |are )?required\b|\bspend limit reached\b|\bexceeds your group's budget\b|\busage credits ran out\b|\busage (?:is paused|credit cap is reached|limit is set to \$0)\b|\breached your (?:specified[\w\s-]*?|API )usage limits\b/i
const LIMIT_CODE = /(?:^|_)spend_limit_reached$|^credits_required$/
const CONTEXT_WORDS = /\bprompt is too long\b|\breached its context window limit\b/i
const AUTH_WORDS = /\binvalid api key\b|\boauth token\b|\/login\b|\bnot logged in\b|\bauthentication required\b|\binvalid auth token\b/i
const OVERLOAD_WORDS = /\boverloaded\b/i
const STATUS_IN_TEXT = /^API Error: (\d{3})\b/

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

const textOf = (result: Record<string, unknown>): string => {
  if (typeof result['result'] === 'string' && result['result'].trim() !== '') return result['result'].trim()
  const errors = Array.isArray(result['errors']) ? result['errors'].filter(item => typeof item === 'string') : []
  return errors.join('; ').trim()
}

const isHttpError = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599

const statusOf = (result: Record<string, unknown>, text: string): number | undefined => {
  if (isHttpError(result['api_error_status'])) return result['api_error_status']
  const stated = STATUS_IN_TEXT.exec(text)?.[1]
  return stated !== undefined && isHttpError(Number(stated)) ? Number(stated) : undefined
}

const classify = (result: Record<string, unknown>, text: string, status: number | undefined): { code: ResultFailure['code']; lead: string } => {
  const apiCode = result['api_error_code']
  if (status === 402 || (typeof apiCode === 'string' && LIMIT_CODE.test(apiCode)) || isQuotaExceededError(text) || QUOTA_WORDS.test(text)) {
    return { code: QUOTA_EXCEEDED_CODE, lead: 'Claude Code stopped on a usage or credit limit, and the request was not retried because a retry could bill' }
  }
  if (result['terminal_reason'] === 'prompt_too_long' || CONTEXT_WORDS.test(text) || isContextWindowExceededError(text)) {
    return { code: CONTEXT_WINDOW_EXCEEDED_CODE, lead: "Claude Code reports the conversation does not fit the model's context window" }
  }
  if (status === 401 || status === 403 || AUTH_WORDS.test(text)) {
    return { code: AUTH_CODE, lead: 'Claude Code could not authenticate' }
  }
  if (status === 429) {
    return { code: RATE_LIMIT_CODE, lead: "Claude's API rate limited the request" }
  }
  if (status === 400) {
    return { code: INVALID_REQUEST_CODE, lead: "Claude's API rejected the request as invalid" }
  }
  if ((status !== undefined && status >= 500) || OVERLOAD_WORDS.test(text)) {
    return { code: SERVER_CODE, lead: "Claude's API was overloaded or failing" }
  }
  const subtype = result['subtype']
  return {
    code: UNKNOWN_CODE,
    lead: typeof subtype === 'string' && subtype !== 'success'
      ? `Claude Code stopped the query with ${subtype}`
      : 'Claude Code ended the query with an error',
  }
}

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
