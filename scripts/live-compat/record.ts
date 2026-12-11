/**
 * What a run leaves behind: the per-version result (JSON and Markdown, written to a results directory) and the one
 * committed record, docs/live-compat.json, which is the only evidence a claim in the README or the package may rest on.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { CHECK_IDS } from './scenario.ts'
import type { CheckId } from './scenario.ts'
import type { CheckResult, Finding, Verdict } from './invariants.ts'

export interface Facts {
  readonly dsh: string
  readonly dshLlm: string
  readonly cordis: string
  readonly bridgeVersion: string
  readonly bridgeCommit: string
  /** True when tracked files differed from the commit during the run. */
  readonly bridgeDirty: boolean
  readonly sdk: string
  readonly cli: string
  readonly node: string
}

export interface StepSummary {
  readonly index: number
  readonly kind: string
  readonly check: CheckId
  readonly expected: readonly string[]
  readonly observed: readonly string[]
  readonly stopReason: string | undefined
  readonly attempts: number
  /** Eight characters of the CLI session that served the step, when the transcripts say. */
  readonly cliSession: string | undefined
}

export interface VersionRun {
  readonly mode: 'live' | 'driver-check'
  readonly facts: Facts
  readonly model: string
  readonly date: string
  readonly planned: number
  readonly attempts: number
  /** Distinct request ids in the CLI transcripts; undefined when there are none to read. */
  readonly transcriptRequests: number | undefined
  readonly checks: readonly CheckResult[]
  readonly findings: readonly Finding[]
  readonly steps: readonly StepSummary[]
  readonly decisionLines: readonly string[]
  readonly notes: readonly string[]
}

export const statusOf = (checks: readonly CheckResult[]): Verdict =>
  checks.some(check => check.verdict === 'fail') ? 'fail' : checks.some(check => check.verdict === 'inconclusive') ? 'inconclusive' : 'pass'

export interface RecordResult {
  readonly dsh: string
  readonly dshLlm: string
  readonly cordis: string
  readonly bridgeVersion: string
  readonly bridgeCommit: string
  readonly sdk: string
  readonly cli: string
  readonly node: string
  readonly model: string
  readonly date: string
  readonly requests: number
  readonly status: Verdict
  readonly checks: Readonly<Record<CheckId, Verdict>>
}

export interface LiveRecord {
  readonly schema: 1
  readonly results: readonly RecordResult[]
}

const COMMIT = /^[0-9a-f]{40}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const VERDICTS: readonly string[] = ['pass', 'fail', 'inconclusive']

const STRING_FIELDS = ['dsh', 'dshLlm', 'cordis', 'bridgeVersion', 'sdk', 'cli', 'node', 'model'] as const

/** The versions CI installs: each must be one exact version, because the workflow is rendered from them. */
const EXACT_VERSION_FIELDS = ['dshLlm', 'cordis'] as const

/** The one way scripts/live-compat loads semver, with the parts it uses typed. semver ships no types, so it is loaded here instead of imported; it is a devDependency and these scripts are not in `files`. */
export const semver = createRequire(import.meta.url)('semver') as {
  valid(version: string): string | null
  satisfies(version: string, range: string, options: { includePrerelease: boolean }): boolean
  Range: new (range: string) => { set: ReadonlyArray<ReadonlyArray<{ value: string }>> }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const resultProblems = (value: unknown, at: string): string[] => {
  if (!isObject(value)) return [`${at} is not an object`]
  const problems = STRING_FIELDS.filter(field => typeof value[field] !== 'string' || value[field] === '').map(field => `${at}.${field} is not a non-empty string`)
  for (const field of EXACT_VERSION_FIELDS) {
    const version = value[field]
    if (typeof version === 'string' && version !== '' && semver.valid(version) !== version) problems.push(`${at}.${field} is not an exact version: ${JSON.stringify(version)}`)
  }
  if (typeof value['bridgeCommit'] !== 'string' || !COMMIT.test(value['bridgeCommit'])) problems.push(`${at}.bridgeCommit is not a 40-character commit`)
  if (typeof value['date'] !== 'string' || !DAY.test(value['date'])) problems.push(`${at}.date is not a YYYY-MM-DD date`)
  if (!Number.isSafeInteger(value['requests']) || (value['requests'] as number) < 0) problems.push(`${at}.requests is not a count`)
  if (typeof value['status'] !== 'string' || !VERDICTS.includes(value['status'])) problems.push(`${at}.status is not pass, fail or inconclusive`)
  const checks = value['checks']
  if (!isObject(checks) || Object.keys(checks).length !== CHECK_IDS.length) problems.push(`${at}.checks does not hold exactly ${CHECK_IDS.join(', ')}`)
  else {
    for (const id of CHECK_IDS) if (typeof checks[id] !== 'string' || !VERDICTS.includes(checks[id])) problems.push(`${at}.checks.${id} is not pass, fail or inconclusive`)
  }
  if (problems.length === 0 && value['status'] === 'pass' && Object.values(checks as Record<string, unknown>).some(verdict => verdict !== 'pass')) {
    problems.push(`${at} has status pass with a check that did not pass`)
  }
  return problems
}

/** Parses docs/live-compat.json strictly. Every problem is named; a record with any is not a record. */
export const parseRecord = (text: string): { readonly record: LiveRecord | undefined; readonly problems: readonly string[] } => {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { record: undefined, problems: ['the record is not JSON'] }
  }
  if (!isObject(parsed) || parsed['schema'] !== 1 || !Array.isArray(parsed['results']) || Object.keys(parsed).length !== 2) {
    return { record: undefined, problems: ['the record is not {"schema": 1, "results": [...]}'] }
  }
  const results: unknown[] = parsed['results']
  const problems = results.flatMap((result, index) => resultProblems(result, `results[${index}]`))
  const seen = results.flatMap(result => (isObject(result) && typeof result['dsh'] === 'string' ? [result['dsh']] : []))
  for (const version of new Set(seen.filter((version, index) => seen.indexOf(version) !== index))) problems.push(`dsh ${version} has more than one result`)
  return problems.length > 0 ? { record: undefined, problems } : { record: { schema: 1, results: results as RecordResult[] }, problems: [] }
}

export const formatRecord = (record: LiveRecord): string => `${JSON.stringify(record, null, 2)}\n`

/** The committed form of a run. Only an all-pass live run on a clean tree may be recorded as evidence of anything. */
export const toRecordResult = (run: VersionRun): RecordResult => {
  if (run.mode !== 'live') throw new Error('only a live run can be recorded')
  if (run.facts.bridgeDirty) throw new Error('tracked files differ from the commit; commit first so the record names what ran')
  const { facts } = run
  return {
    dsh: facts.dsh, dshLlm: facts.dshLlm, cordis: facts.cordis, bridgeVersion: facts.bridgeVersion, bridgeCommit: facts.bridgeCommit,
    sdk: facts.sdk, cli: facts.cli, node: facts.node, model: run.model, date: run.date, requests: run.attempts,
    status: statusOf(run.checks), checks: Object.fromEntries(run.checks.map(check => [check.id, check.verdict])) as Record<CheckId, Verdict>,
  }
}

export const mergeResult = (record: LiveRecord, result: RecordResult): LiveRecord => ({
  schema: 1,
  results: [...record.results.filter(existing => existing.dsh !== result.dsh), result].toSorted((a, b) => a.dsh.localeCompare(b.dsh, 'en', { numeric: true })),
})

/** Atomic: written beside the record and renamed over it, so a crash leaves the old record or the new one. */
export const updateRecordFile = (path: string, result: RecordResult): void => {
  const { record, problems } = parseRecord(readFileSync(path, 'utf8'))
  if (record === undefined) throw new Error(`${path} is not a valid record: ${problems.join('; ')}`)
  const next = `${path}.tmp`
  writeFileSync(next, formatRecord(mergeResult(record, result)))
  renameSync(next, path)
}

const cell = (text: string): string => text.replaceAll('|', '\\|').replaceAll('\n', ' ')

export const renderMarkdown = (run: VersionRun): string => {
  const { facts } = run
  const lines = [
    `# live-compat: dsh ${facts.dsh} (${run.mode})`,
    '',
    `- date: ${run.date}`,
    `- model: ${run.model}`,
    `- bridge: dsh-cc-bridge ${facts.bridgeVersion} at ${facts.bridgeCommit}${facts.bridgeDirty ? ' (tracked files modified)' : ''}`,
    `- dsh-llm ${facts.dshLlm}, cordis ${facts.cordis}, Agent SDK ${facts.sdk}, Claude Code CLI ${facts.cli}, node ${facts.node}`,
    `- requests: planned ${run.planned}, dsh attempts ${run.attempts}, CLI transcript ${run.transcriptRequests ?? 'not read'}`,
    '',
    '## Checks',
    '',
    '| check | verdict | reasons |',
    '|---|---|---|',
    ...run.checks.map(check => `| ${check.id} | ${check.verdict.toUpperCase()} | ${cell(check.reasons.join('; ') || '-')} |`),
    '',
    '## Steps: decision per call, expected by the rule against observed',
    '',
    '| step | kind | check | expected | observed | stop | attempts | CLI session |',
    '|---|---|---|---|---|---|---|---|',
    ...run.steps.map(step => `| ${step.index} | ${step.kind} | ${step.check} | ${cell(step.expected.join(', ') || '-')} | ${cell(step.observed.join(', ') || '-')} | ${step.stopReason ?? '-'} | ${step.attempts} | ${step.cliSession ?? '-'} |`),
    '',
    '## Bridge decision lines',
    '',
    ...(run.decisionLines.length === 0 ? ['none'] : ['```', ...run.decisionLines, '```']),
  ]
  if (run.notes.length > 0) lines.push('', '## Notes', '', ...run.notes.map(note => `- ${note}`))
  return `${lines.join('\n')}\n`
}

export const renderSummary = (runs: readonly VersionRun[]): string => [
  '# live-compat summary',
  '',
  '| dsh | mode | status | requests | ' + CHECK_IDS.join(' | ') + ' |',
  '|---|---|---|---|' + CHECK_IDS.map(() => '---').join('|') + '|',
  ...runs.map(run => `| ${run.facts.dsh} | ${run.mode} | ${statusOf(run.checks).toUpperCase()} | ${run.attempts} | ${CHECK_IDS.map(id => (run.checks.find(check => check.id === id)?.verdict ?? 'none').toUpperCase()).join(' | ')} |`),
  '',
].join('\n')
