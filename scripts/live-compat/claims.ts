/**
 * The claims guard: what the README and the package say was tested may not exceed what docs/live-compat.json shows,
 * and the package may not drop a dsh version the record shows passing.
 * The functions are pure; the module itself loads record.ts, which loads semver. tests/live-compat.test.mjs reads the files and hands them in.
 */

import { semver } from './record.ts'
import type { LiveRecord, RecordResult } from './record.ts'

export interface ClaimsInput {
  readonly record: LiveRecord
  readonly readme: string
  readonly peers: Readonly<Record<string, string | undefined>>
  /** The model's name as MODELS in src/models.ts gives it, for the record's model id. */
  readonly modelNames: Readonly<Record<string, string>>
}

/** A README line that may claim a live test, one for each commit versions were run at: `Tested with dsh 0.2.1-rc.2, 0.2.2-rc.5 and 0.2.3-alpha.4 on Claude Haiku 5.5 (commit 0123abc).` */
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
  const named = new Set<string>()
  for (const [, versions, model, commit] of canonical) {
    for (const version of versionsIn(versions)) {
      if (named.has(version)) problems.push(`README names dsh ${version} as tested more than once`)
      named.add(version)
      const result = input.record.results.find(item => item.dsh === version)
      if (result === undefined || result.status !== 'pass') problems.push(`README says dsh ${version} was tested; the record has ${result === undefined ? 'no result' : `a ${result.status} result`} for it`)
      else if (input.modelNames[result.model] !== model) problems.push(`README says dsh ${version} was tested on ${model}; the record says ${input.modelNames[result.model] ?? result.model}`)
      else if (!result.bridgeCommit.startsWith(commit)) problems.push(`README names commit ${commit} for dsh ${version}; the record says ${result.bridgeCommit.slice(0, commit.length)}`)
    }
  }
  return problems
}

/** The alternatives of a range: `^1 || ^2` has two. */
const branches = (range: string): string[] => new semver.Range(range).set.map(set => set.map(comparator => comparator.value).join(' '))

const peerProblems = (input: ClaimsInput): string[] => Object.entries(PEER_FIELDS).flatMap(([peer, field]) => {
  const range = input.peers[peer]
  if (range === undefined) return [`package.json has no peer dependency on ${peer}`]
  if (range.trim() === '*') return []
  const problems = branches(range).filter(branch => !passed(input.record).some(result => semver.satisfies(result[field], branch, { includePrerelease: true })))
    .map(branch => `the ${peer} range "${range}" has the alternative "${branch}", which no passing result in the record satisfies`)
  for (const result of input.record.results.filter(item => item.status === 'fail' && semver.satisfies(item[field], range, { includePrerelease: true }))) {
    problems.push(`the ${peer} range "${range}" admits ${result[field]}, which failed in the record (dsh ${result.dsh})`)
  }
  return problems
})

/**
 * dsh decides whether to load a plugin from the running dsh version alone: it must satisfy every @deepseek-ai/dsh or
 * @deepseek-ai/dsh-* peer range, prereleases included, and an empty range is unmet. Other peers, cordis among them, play no part.
 */
const isDshPeer = (name: string): boolean => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')

const loadProblems = (input: ClaimsInput): string[] => passed(input.record).flatMap(result => Object.entries(input.peers).flatMap(([peer, range]) =>
  range === undefined || !isDshPeer(peer) || (range.trim() !== '' && semver.satisfies(result.dsh, range, { includePrerelease: true }))
    ? []
    : [`the record shows dsh ${result.dsh} passing, but dsh ${result.dsh} would not load the bridge: the ${peer} range "${range}" does not admit it`]))

export const claimsProblems = (input: ClaimsInput): string[] => [...readmeProblems(input), ...peerProblems(input), ...loadProblems(input)]
