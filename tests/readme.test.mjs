/**
 * The README's long-context tiers hold the same models as MODELS, so a tier moved in src/models.ts cannot leave the README saying the old thing.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MODELS } from '../src/models.ts'

const README = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')

const shortName = entry => entry.name.replace(/^Claude /, '')
const CATALOGUE = MODELS.map(shortName)

const expectMatch = (text, pattern, what) => {
  const found = text.match(pattern)
  if (found === null) throw new Error(`README no longer has ${what}`)
  return found[1]
}

/** "Opus 5 to 4.7" is a run of the catalogue; "Sonnet 5 and 5.5" repeats the family; anything else must be a single "Family N". */
const namesIn = clause => {
  const names = new Set()
  for (const [, family, first, last] of clause.matchAll(/(\w+) ([\d.]+) to ([\d.]+)/g)) {
    const from = CATALOGUE.indexOf(`${family} ${first}`)
    const to = CATALOGUE.indexOf(`${family} ${last}`)
    for (const name of CATALOGUE.slice(from, to + 1)) if (name.startsWith(`${family} `)) names.add(name)
  }
  let family
  for (const token of clause.replace(/(\w+) ([\d.]+) to ([\d.]+)/g, '').split(/,|\band\b/).map(part => part.trim()).filter(Boolean)) {
    const parts = token.match(/^(?:(Fable|Opus|Sonnet|Haiku) )?([\d.]+)$/)
    if (parts === null) {
      names.add(`unparsed "${token}"`)
      continue
    }
    family = parts[1] ?? family
    names.add(`${family} ${parts[2]}`)
  }
  return names
}

const readmeProblems = readme => {
  const lines = readme.split('\n')
  const start = lines.findIndex(line => line.includes('# Also ask for the 1M window'))
  const end = lines.findIndex((line, index) => index > start && /^\s*longContext:/.test(line))
  if (start === -1 || end === -1) throw new Error('README no longer has the longContext comment block')
  const block = lines.slice(start, end).map(line => line.replace(/^\s*#\s?/, '')).join(' ')
  const sentences = block.split(/\.(?=\s[A-Z])/).map(sentence => sentence.trim())
  const tiers = {
    'opt-in': namesIn(expectMatch(sentences.find(sentence => sentence.startsWith('Also ask for the 1M window')) ?? '', /on (.*?), where/, 'the opt-in sentence')),
    default: namesIn(expectMatch(sentences.find(sentence => sentence.endsWith('get 1M without this')) ?? '', /^(.*) get 1M without this$/, 'the default sentence')),
    none: namesIn(expectMatch(sentences.find(sentence => /stay at 200K\.?$/.test(sentence)) ?? '', /^(.*) stay at 200K/, 'the 200K sentence')),
  }
  const problems = []
  for (const entry of MODELS) {
    const where = Object.keys(tiers).filter(tier => tiers[tier].has(shortName(entry)))
    if (where.length !== 1) problems.push(`${shortName(entry)} is in ${where.length === 0 ? 'no tier' : where.join(' and ')}; MODELS says ${entry.longContext}`)
    else if (where[0] !== entry.longContext) problems.push(`${shortName(entry)} is ${where[0]} in the README; MODELS says ${entry.longContext}`)
  }
  for (const name of Object.values(tiers).flatMap(names => [...names])) {
    if (!CATALOGUE.includes(name)) problems.push(`the README names ${name}, which MODELS does not list`)
  }
  const works = lines.find(line => line.startsWith('**Works.**'))
  if (works === undefined) throw new Error('README no longer has the Works paragraph')
  const never = namesIn(expectMatch(works.split(/\.(?=\s[A-Z])/).find(sentence => sentence.includes('never for')) ?? '', /never for (.*?)\.?$/, 'the "never for" clause of the Works paragraph'))
  const none = MODELS.filter(entry => entry.longContext === 'none').map(shortName)
  if ([...never].sort().join('|') !== [...none].sort().join('|')) {
    problems.push(`the Works paragraph says never ${[...never].join(', ')}; MODELS has none for ${none.join(', ')}`)
  }
  return problems
}

const mutated = (...edits) => edits.reduce((text, [from, to]) => {
  assert.ok(text.includes(from), `README no longer contains "${from}", so this mutation tests nothing`)
  return text.replace(from, to)
}, README)

test('the README tiers and the Works paragraph hold exactly the models MODELS puts in each tier', () => {
  assert.deepEqual(readmeProblems(README), [])
})

test('a model moved to opt-in in the README while MODELS keeps it default is reported', () => {
  const problems = readmeProblems(mutated(['Opus 4.6 and Sonnet 4.6, where', 'Opus 4.6, Sonnet 4.6 and Haiku 5.5, where']))
  assert.deepEqual(problems, ['Haiku 5.5 is in opt-in and default; MODELS says default'])
})

test('a model dropped from the README tiers is reported', () => {
  const problems = readmeProblems(mutated([' and Haiku 5.5 get 1M', ' get 1M']))
  assert.deepEqual(problems, ['Haiku 5.5 is in no tier; MODELS says default'])
})

test('a model the README names and MODELS does not list is reported', () => {
  const problems = readmeProblems(mutated(['Fable 5 and Haiku 4.5 stay', 'Fable 5, Haiku 4.5 and Haiku 9 stay']))
  assert.deepEqual(problems, ['the README names Haiku 9, which MODELS does not list'])
})

test('a model in the wrong tier in the README is reported', () => {
  const problems = readmeProblems(mutated(['Fable 5 and Haiku 4.5 stay', 'Fable 5 stay'], ['Opus 4.6 and Sonnet 4.6, where', 'Opus 4.6, Sonnet 4.6 and Haiku 4.5, where']))
  assert.deepEqual(problems, ['Haiku 4.5 is opt-in in the README; MODELS says none'])
})

test('the Works paragraph naming a different never set than the none tier is reported', () => {
  const problems = readmeProblems(mutated(['never for Fable 5 and Haiku 4.5', 'never for Fable 5']))
  assert.deepEqual(problems, ['the Works paragraph says never Fable 5; MODELS has none for Fable 5, Haiku 4.5'])
})
