/**
 * The README's long-context tiers hold the same models as MODELS, so a tier moved in src/models.ts cannot leave the README saying the old thing.
 * Its two child-environment paragraphs hold the same variables as CHILD_ENV and AUTH_REDIRECTS in src/adapter.ts.
 * Its images paragraph holds the limits of src/images.ts and the image tiers of src/models.ts.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MODELS, imageTierFor } from '../src/models.ts'
import { MAX_REQUEST_IMAGES, MAX_REQUEST_IMAGE_BASE64_BYTES, REQUEST_IMAGE_BYTES } from '../src/images.ts'

const README = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')
const ADAPTER = readFileSync(join(import.meta.dirname, '..', 'src', 'adapter.ts'), 'utf8')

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

const replaced = (text, edits) => edits.reduce((current, [from, to]) => {
  assert.ok(current.includes(from), `the text no longer contains "${from}", so this mutation tests nothing`)
  return current.replace(from, to)
}, text)

const mutated = (...edits) => replaced(README, edits)
const mutatedAdapter = (...edits) => replaced(ADAPTER, edits)

/** The adapter keeps both consts private, so the test reads their literals; a literal it cannot find or read throws instead of leaving the check with nothing to hold. */
const entriesOf = (source, literal, entry, what) => {
  const block = source.match(literal)
  if (block === null) throw new Error(`src/adapter.ts no longer has ${what}`)
  const entries = block[1].split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const found = line.match(entry)
    if (found === null) throw new Error(`${what} has a line this test cannot read: ${line}`)
    return found.slice(1)
  })
  if (entries.length === 0) throw new Error(`${what} has no entries`)
  return entries
}

const childEnvOf = source => entriesOf(source, /^const CHILD_ENV = \{\n([\s\S]*?)^\}$/m, /^([A-Z][A-Z0-9_]*): '([^']*)',?$/, 'the CHILD_ENV literal')
const authRedirectsOf = source => entriesOf(source, /^const AUTH_REDIRECTS = \[\n([\s\S]*?)^\] as const$/m, /^'([A-Z][A-Z0-9_]*)',?$/, 'the AUTH_REDIRECTS literal').map(([name]) => name)

const paragraphStarting = (readme, start) => {
  const paragraph = readme.split('\n').find(line => line.startsWith(start))
  if (paragraph === undefined) throw new Error(`README no longer has the paragraph starting "${start}"`)
  return paragraph
}

/** Every `NAME=value` the child is started with is in the paragraph, and the paragraph names no variable CHILD_ENV lacks. */
const childEnvProblems = (readme, source) => {
  const paragraph = paragraphStarting(readme, 'Some decisions are taken for you')
  const pairs = childEnvOf(source)
  const problems = pairs
    .filter(([name, value]) => !paragraph.includes(`\`${name}=${value}\``))
    .map(([name, value]) => `the README paragraph does not name ${name}=${value}`)
  for (const [, name] of paragraph.matchAll(/`([A-Z][A-Z0-9_]*)=[^`]*`/g)) {
    if (!pairs.some(([key]) => key === name)) problems.push(`the README names ${name}, which CHILD_ENV does not set`)
  }
  return problems
}

/** Every variable AUTH_REDIRECTS removes is in the paragraph, and the paragraph names no variable it leaves in. */
const authRedirectsProblems = (readme, source) => {
  const paragraph = paragraphStarting(readme, 'The variables that would move the child onto a different account')
  const names = authRedirectsOf(source)
  const problems = names
    .filter(name => !paragraph.includes(`\`${name}\``))
    .map(name => `the README paragraph does not name ${name}`)
  for (const [, name] of paragraph.matchAll(/`([A-Z][A-Z0-9_]*)`/g)) {
    if (!names.includes(name)) problems.push(`the README names ${name}, which AUTH_REDIRECTS does not remove`)
  }
  return problems
}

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

test('the README paragraph names every variable CHILD_ENV starts the child with, at the value set', () => {
  assert.deepEqual(childEnvProblems(README, ADAPTER), [])
})

test('a variable added to CHILD_ENV and not named in the README is reported', () => {
  const source = mutatedAdapter(["  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',\n", "  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',\n  DISABLE_TELEMETRY: '1',\n"])
  assert.deepEqual(childEnvProblems(README, source), ['the README paragraph does not name DISABLE_TELEMETRY=1'])
})

test('a variable dropped from the README paragraph is reported', () => {
  const readme = mutated([' and `DISABLE_AUTO_COMPACT=1`', ''])
  assert.deepEqual(childEnvProblems(readme, ADAPTER), ['the README paragraph does not name DISABLE_AUTO_COMPACT=1'])
})

test('a value the README paragraph gives differently from CHILD_ENV is reported', () => {
  const readme = mutated(['`DISABLE_AUTO_COMPACT=1`', '`DISABLE_AUTO_COMPACT=0`'])
  assert.deepEqual(childEnvProblems(readme, ADAPTER), ['the README paragraph does not name DISABLE_AUTO_COMPACT=1'])
})

test('a variable the README paragraph names and CHILD_ENV no longer sets is reported', () => {
  const source = mutatedAdapter(["  DISABLE_AUTO_COMPACT: '1',\n", ''])
  assert.deepEqual(childEnvProblems(README, source), ['the README names DISABLE_AUTO_COMPACT, which CHILD_ENV does not set'])
})

test('a CHILD_ENV literal that is missing, unreadable or empty throws instead of holding nothing', () => {
  assert.throws(() => childEnvProblems(README, mutatedAdapter(['const CHILD_ENV = {', 'const CHILD_ENVIRONMENT = {'])), /no longer has the CHILD_ENV literal/)
  assert.throws(() => childEnvProblems(README, mutatedAdapter(["  DISABLE_AUTO_COMPACT: '1',", '  DISABLE_AUTO_COMPACT: flag,'])), /cannot read: DISABLE_AUTO_COMPACT: flag,/)
  assert.throws(() => childEnvProblems(README, mutatedAdapter([/const CHILD_ENV = \{[^}]*\}/.exec(ADAPTER)[0], 'const CHILD_ENV = {\n}'])), /has no entries/)
})

test('the README paragraph names every variable AUTH_REDIRECTS removes and no other', () => {
  assert.deepEqual(authRedirectsProblems(README, ADAPTER), [])
})

test('a variable added to AUTH_REDIRECTS and not named in the README is reported', () => {
  const source = mutatedAdapter(["  'CLAUDE_CODE_USE_VERTEX',\n", "  'CLAUDE_CODE_USE_VERTEX',\n  'CLAUDE_CODE_USE_FOUNDRY',\n"])
  assert.deepEqual(authRedirectsProblems(README, source), ['the README paragraph does not name CLAUDE_CODE_USE_FOUNDRY'])
})

test('a variable dropped from the README paragraph on account redirects is reported', () => {
  const readme = mutated(['`CLAUDE_CODE_USE_BEDROCK` and `CLAUDE_CODE_USE_VERTEX`', '`CLAUDE_CODE_USE_BEDROCK`'])
  assert.deepEqual(authRedirectsProblems(readme, ADAPTER), ['the README paragraph does not name CLAUDE_CODE_USE_VERTEX'])
})

test('a variable the README paragraph names and AUTH_REDIRECTS no longer removes is reported', () => {
  const source = mutatedAdapter(["  'ANTHROPIC_AUTH_TOKEN',\n", ''])
  assert.deepEqual(authRedirectsProblems(README, source), ['the README names ANTHROPIC_AUTH_TOKEN, which AUTH_REDIRECTS does not remove'])
})

test('an AUTH_REDIRECTS literal that is missing or unreadable throws instead of holding nothing', () => {
  assert.throws(() => authRedirectsProblems(README, mutatedAdapter(['const AUTH_REDIRECTS = [', 'const REDIRECTS = ['])), /no longer has the AUTH_REDIRECTS literal/)
  assert.throws(() => authRedirectsProblems(README, mutatedAdapter(["  'ANTHROPIC_BASE_URL',", '  ANTHROPIC_BASE_URL,'])), /cannot read: ANTHROPIC_BASE_URL,/)
})

test('a README without either child-environment paragraph throws instead of holding nothing', () => {
  assert.throws(() => childEnvProblems(mutated(['Some decisions are taken for you', 'Some decisions are made for you']), ADAPTER), /no longer has the paragraph starting "Some decisions are taken for you"/)
  assert.throws(() => authRedirectsProblems(mutated(['The variables that would move the child onto a different account', 'The variables that would move the child']), ADAPTER), /no longer has the paragraph starting "The variables that would move the child onto a different account"/)
})

const MIB = 1024 * 1024

/** The sizes and counts the images paragraph states are the constants the bridge asks dsh for, and the models it gives the smaller edge are the standard-resolution ones. */
const imageProblems = readme => {
  const paragraph = paragraphStarting(readme, '**Images.**')
  const edges = expectMatch(paragraph, /(long edge of \d+ px, or \d+ px on .*?, and to [\d.]+ MiB)/, 'the long-edge sentence')
  const [, high, standard, models, mib] = edges.match(/long edge of (\d+) px, or (\d+) px on (.*?), and to ([\d.]+) MiB/)
  const carried = expectMatch(paragraph, /(at most \d+ images and \d+ MiB of base64)/, 'the request limits')
  const [, images, base64] = carried.match(/at most (\d+) images and (\d+) MiB of base64/)
  const problems = []
  const highEdge = imageTierFor(MODELS.find(entry => entry.resolution === 'high').id).longEdge
  const standardEdge = imageTierFor(MODELS.find(entry => entry.resolution === 'standard').id).longEdge
  if (Number(high) !== highEdge) problems.push(`the README says a long edge of ${high} px; the high tier asks for ${highEdge}`)
  if (Number(standard) !== standardEdge) problems.push(`the README says ${standard} px on the standard models; the tier asks for ${standardEdge}`)
  const named = [...namesIn(models)].sort().join(', ')
  const standardModels = MODELS.filter(entry => entry.resolution === 'standard').map(shortName).sort().join(', ')
  if (named !== standardModels) problems.push(`the README gives ${named} the smaller edge; MODELS has ${standardModels}`)
  if (Number(mib) * MIB !== REQUEST_IMAGE_BYTES) problems.push(`the README says ${mib} MiB per image; the bridge asks for ${REQUEST_IMAGE_BYTES} bytes`)
  if (Number(images) !== MAX_REQUEST_IMAGES) problems.push(`the README says ${images} images; the bridge allows ${MAX_REQUEST_IMAGES}`)
  if (Number(base64) * MIB !== MAX_REQUEST_IMAGE_BASE64_BYTES) problems.push(`the README says ${base64} MiB of base64; the bridge allows ${MAX_REQUEST_IMAGE_BASE64_BYTES} bytes`)
  return problems
}

test('the README images paragraph states the sizes, the models of the smaller tier and the request limits the bridge uses', () => {
  assert.deepEqual(imageProblems(README), [])
})

test('an image size, tier model or request limit the README states differently from the bridge is reported', () => {
  assert.deepEqual(imageProblems(mutated(['long edge of 2000 px, or', 'long edge of 2576 px, or'])), ['the README says a long edge of 2576 px; the high tier asks for 2000'])
  assert.deepEqual(imageProblems(mutated(['or 1568 px on', 'or 1500 px on'])), ['the README says 1500 px on the standard models; the tier asks for 1568'])
  assert.deepEqual(imageProblems(mutated(['Opus 4.6, Sonnet 4.6 and Haiku 4.5, and to', 'Opus 4.6 and Haiku 4.5, and to'])), ['the README gives Haiku 4.5, Opus 4.6 the smaller edge; MODELS has Haiku 4.5, Opus 4.6, Sonnet 4.6'])
  assert.deepEqual(imageProblems(mutated(['and to 3.75 MiB', 'and to 5 MiB'])), [`the README says 5 MiB per image; the bridge asks for ${REQUEST_IMAGE_BYTES} bytes`])
  assert.deepEqual(imageProblems(mutated(['at most 100 images', 'at most 20 images'])), ['the README says 20 images; the bridge allows 100'])
  assert.deepEqual(imageProblems(mutated(['and 20 MiB of base64', 'and 10 MiB of base64'])), [`the README says 10 MiB of base64; the bridge allows ${MAX_REQUEST_IMAGE_BASE64_BYTES} bytes`])
})

test('a README without the images paragraph or its sentences throws instead of holding nothing', () => {
  assert.throws(() => imageProblems(mutated(['**Images.**', '**Pictures.**'])), /no longer has the paragraph starting "\*\*Images\.\*\*"/)
  assert.throws(() => imageProblems(mutated(['long edge of', 'edge of'])), /no longer has the long-edge sentence/)
  assert.throws(() => imageProblems(mutated(['at most 100 images', 'at most a hundred images'])), /no longer has the request limits/)
})
