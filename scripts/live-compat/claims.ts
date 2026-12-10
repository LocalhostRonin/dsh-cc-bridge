/**
 * The claims guard: what the README and the package say was tested may not exceed what docs/live-compat.json shows.
 * Pure; tests/live-compat.test.mjs reads the files and hands them in, with the semver functions.
 */

import type { LiveRecord, RecordResult } from './record.ts'

export interface RangeTools {
  satisfies(version: string, range: string): boolean
  /** The alternatives of a range: `^1 || ^2` has two. */
  branches(range: string): string[]
}

export interface ClaimsInput {
  readonly record: LiveRecord
  readonly readme: string
  /** The docs pages, by name, that state which dsh-llm the bridge was tested against. */
  readonly docs: Readonly<Record<string, string>>
  readonly peers: Readonly<Record<string, string | undefined>>
  /** The dsh-llm the offline suite is pinned to. */
  readonly pinnedDshLlm: string
  /** The model's name as MODELS in src/models.ts gives it, for the record's model id. */
  readonly modelNames: Readonly<Record<string, string>>
  readonly range: RangeTools
}

/** The one README line that may claim a live test: `Tested with dsh 0.2.1-rc.2, 0.2.2-rc.5 and 0.2.3-alpha.4 on Claude Haiku 5.5 (commit 0123abc).` */
const CANONICAL = /^Tested with dsh (\S.*?) on (.+?) \(commit ([0-9a-f]{7,40})\)\.$/

const CLAIM_WORDS = /\btested (?:with|against|on)\b/i

const PEER_FIELDS: Readonly<Record<string, 'cordis' | 'dshLlm'>> = {
  '@deepseek-ai/cordis': 'cordis',
  '@deepseek-ai/dsh-llm': 'dshLlm',
}

const passed = (record: LiveRecord): RecordResult[] => record.results.filter(result => result.status === 'pass')

const versionsIn = (list: string): string[] => list.split(/,\s*|\s+and\s+/).map(version => version.trim()).filter(version => version !== '')

const readmeProblems = (input: ClaimsInput): string[] => {
  const lines = input.readme.split('\n').map(line => line.trim()).filter(line => CLAIM_WORDS.test(line))
  const problems = lines.filter(line => !CANONICAL.test(line)).map(line => `README claims "${line.slice(0, 60)}", in a form this guard cannot check; write it as "Tested with dsh <versions> on <model> (commit <sha>)."`)
  const canonical = lines.flatMap(line => {
    const found = CANONICAL.exec(line)
    return found === null ? [] : [found]
  })
  if (canonical.length > 1) problems.push('README has more than one "Tested with" line')
  for (const [, versions, model, commit] of canonical.slice(0, 1)) {
    for (const version of versionsIn(versions)) {
      const result = input.record.results.find(item => item.dsh === version)
      if (result === undefined || result.status !== 'pass') problems.push(`README says dsh ${version} was tested; the record has ${result === undefined ? 'no result' : `a ${result.status} result`} for it`)
      else if (input.modelNames[result.model] !== model) problems.push(`README says dsh ${version} was tested on ${model}; the record says ${input.modelNames[result.model] ?? result.model}`)
      else if (!result.bridgeCommit.startsWith(commit)) problems.push(`README names commit ${commit} for dsh ${version}; the record says ${result.bridgeCommit.slice(0, commit.length)}`)
    }
  }
  return problems
}

const docProblems = (input: ClaimsInput): string[] => {
  const known = new Set([input.pinnedDshLlm, ...passed(input.record).map(result => result.dshLlm)])
  return Object.entries(input.docs).flatMap(([name, text]) => [...text.matchAll(/was tested against `@deepseek-ai\/dsh-llm` ([\w.-]+)/g)]
    .map(found => found[1].replace(/\.$/, '')).filter(version => !known.has(version))
    .map(version => `${name} says the bridge was tested against dsh-llm ${version}; the record and the pin say ${[...known].join(', ')}`))
}

const peerProblems = (input: ClaimsInput): string[] => Object.entries(PEER_FIELDS).flatMap(([peer, field]) => {
  const range = input.peers[peer]
  if (range === undefined) return [`package.json has no peer dependency on ${peer}`]
  if (range.trim() === '*') return []
  const problems = input.range.branches(range).filter(branch => !passed(input.record).some(result => input.range.satisfies(result[field], branch)))
    .map(branch => `the ${peer} range "${range}" has the alternative "${branch}", which no passing result in the record satisfies`)
  for (const result of input.record.results.filter(item => item.status === 'fail' && input.range.satisfies(item[field], range))) {
    problems.push(`the ${peer} range "${range}" admits ${result[field]}, which failed in the record (dsh ${result.dsh})`)
  }
  return problems
})

export const claimsProblems = (input: ClaimsInput): string[] => [...readmeProblems(input), ...docProblems(input), ...peerProblems(input)]
