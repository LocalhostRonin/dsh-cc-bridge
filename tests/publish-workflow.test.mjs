/**
 * The release workflow, held offline to the maintainer's intent: pushing a version tag publishes to npm with no later approval, so
 * nothing may be published unless every check passed. It runs on a version tag and on nothing else, calls ci.yml whole, and publishes
 * only in a job that needs that call and has no `if:`. It signs in to npm with its OIDC identity and holds no stored credential,
 * publishes with provenance, builds from the whole history, refuses a tag that is not the version in package.json, and has no key that
 * lets a job go on past a failing step. ci.yml is held to being callable, to leaving release tags to this workflow, and to having
 * no key or condition that forgives or skips a check; a command that swallows its own failure is not looked for.
 * docs/development.md names the fields npm matches the workflow by, and they are held to package.json and to the file.
 *
 * What this cannot show is that npm accepts the OIDC sign-in, which needs the trusted publisher on npmjs.com and a real run, or that
 * GitHub skips a job when a job it needs failed or was cancelled, which is GitHub's rule for a job with `needs` and no `if:`.
 *
 * Run with: node --experimental-test-module-mocks --test tests/publish-workflow.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const WORKFLOW_FILE = 'publish.yml'

const readWorkflow = (file = WORKFLOW_FILE) => readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')

/** The workflow's lines without comments and blank lines, so a property reads what runs and not what is said about it. */
const codeLines = workflow => workflow.split('\n').filter(line => !/^\s*#/.test(line)).map(line => line.replace(/\s+#.*$/, '')).filter(line => line.trim() !== '')

/** The lines of a top-level key, the key included, up to the next top-level key. */
const topBlock = (lines, key) => {
  const at = lines.indexOf(`${key}:`)
  if (at < 0) return undefined
  const end = lines.findIndex((line, index) => index > at && /^\S/.test(line))
  return lines.slice(at, end < 0 ? undefined : end).join('\n')
}

/** The lines of each job, by the line that names it: every line of the jobs block indented by two spaces names one. */
const jobsOf = lines => {
  const jobs = new Map()
  let body
  for (const line of topBlock(lines, 'jobs')?.split('\n').slice(1) ?? []) {
    if (/^ {2}\S/.test(line)) jobs.set(line, body = [])
    else body?.push(line)
  }
  return jobs
}

const publishJob = lines => jobsOf(lines).get('  publish:') ?? []

/** The steps of a job, each as the text after its `- `: its first line has no indent and the lines after it have eight spaces. */
const stepsOf = lines => {
  const at = lines.indexOf('    steps:')
  return at < 0 ? [] : lines.slice(at + 1).join('\n').split(/^ {6}- /m).slice(1)
}

const usesOf = step => /^(?: {8})?uses: (.+)$/m.exec(step)?.[1]

/** What a step runs: the line after `run:`, or the dedented lines of a `run: |` block. */
const runOf = step => {
  const lines = step.split('\n')
  const at = lines.findIndex(line => /^(?: {8})?run: /.test(line))
  if (at < 0) return undefined
  const value = lines[at].replace(/^(?: {8})?run: /, '')
  if (value !== '|') return value
  const body = lines.slice(at + 1)
  const end = body.findIndex(line => !line.startsWith('          '))
  return body.slice(0, end < 0 ? undefined : end).map(line => line.slice(10)).join('\n')
}

/**
 * The keys that may stand at each level of the workflow. Any other key, such as `continue-on-error`, `if`, `defaults` or `strategy`, can let
 * the job go on past a failing step or change what runs, and none of the properties below reads them. The workflow has no use for them, so
 * a key that is not named here is refused, whatever its name, rather than refusing the keys known to do harm.
 */
const ALLOWED_KEYS = [
  ['top-level', ['name', 'on', 'permissions', 'jobs']],
  ['publish job', ['needs', 'runs-on', 'timeout-minutes', 'permissions', 'steps']],
  ['step', ['name', 'uses', 'with', 'env', 'run']],
]

const keyOf = line => line.trim().split(':')[0]

/** The keys at each level of ALLOWED_KEYS, in the same order: the top-level lines, the publish job's lines at four spaces, a step's first line and its lines at eight. */
const keysByLevel = lines => [
  lines.filter(line => /^\S/.test(line)),
  publishJob(lines).filter(line => /^ {4}\S/.test(line)),
  stepsOf(publishJob(lines)).flatMap(step => step.split('\n').filter((line, index) => index === 0 || /^ {8}\S/.test(line))),
].map(level => level.map(keyOf))

/** Each is a tag, the package.json version it is held to, and whether the guard lets it through. */
const GUARD_CASES = [
  { tag: 'v1.2.3', version: '1.2.3', accepted: true },
  { tag: 'v1.2.4', version: '1.2.3', accepted: false },
  { tag: '1.2.3', version: '1.2.3', accepted: false },
  { tag: 'v1.2.3-rc.1', version: '1.2.3', accepted: false },
  { tag: '', version: '1.2.3', accepted: false },
]

const acceptsTag = (script, tag, version) => {
  const directory = mkdtempSync(join(tmpdir(), 'publish-guard-'))
  try {
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version }))
    return spawnSync('bash', ['-e', '-c', script], { cwd: directory, env: { PATH: process.env.PATH, TAG: tag } }).status === 0
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const guardOutcomes = new Map()

/** The guard step's script run the way the runner runs it, against each case. A script is run once however many mutants share it. */
const guardProblems = script => {
  if (script === undefined) return ['there is no tag guard: a step that compares $TAG with the version in package.json']
  if (!guardOutcomes.has(script)) {
    guardOutcomes.set(script, GUARD_CASES.flatMap(({ tag, version, accepted }) =>
      acceptsTag(script, tag, version) === accepted ? [] : [`the tag guard ${accepted ? 'refuses' : 'accepts'} tag "${tag}" for version ${version}`]))
  }
  return guardOutcomes.get(script)
}

const PUBLISH_WORD = /\bpublish\b/
const PUBLISH_TOOL = /\b(?:npm|pnpm|yarn|npx|gh)\b/

const problemsOf = workflow => {
  const problems = []
  const expect = (ok, message) => {
    if (!ok) problems.push(message)
  }
  const lines = codeLines(workflow)
  const text = lines.join('\n')
  const publish = publishJob(lines)
  const steps = stepsOf(publish)
  const runs = steps.map(runOf)

  keysByLevel(lines).forEach((keys, level) => {
    const [name, allowed] = ALLOWED_KEYS[level]
    const refused = keys.filter(key => !allowed.includes(key))
    expect(refused.length === 0, `the ${name} keys must be only ${allowed.join(', ')}, not ${refused.join(', ')}: any other key, such as continue-on-error or if, can let the job go on past a failing step`)
  })
  expect(topBlock(lines, 'on') === 'on:\n  push:\n    tags:\n      - "v*"', 'it must run on a pushed tag matching v* and on nothing else')
  expect(topBlock(lines, 'permissions') === 'permissions:\n  contents: read', 'the workflow-wide permissions must be contents: read and nothing else')
  const jobs = jobsOf(lines)
  expect(JSON.stringify([...jobs.keys()]) === '["  checks:","  publish:"]', 'the jobs must be checks and publish, and nothing else')
  expect(jobs.get('  checks:')?.join('\n') === '    uses: ./.github/workflows/ci.yml', 'the checks job must call ci.yml and do nothing else, so every job of ci.yml runs on the tag')
  expect(publish.includes('    needs: checks'), 'the publish job must need checks, so that a failed or cancelled check skips it')
  expect(publish.includes('    runs-on: ubuntu-latest'), 'it must run on a GitHub-hosted runner, ubuntu-latest, the only kind trusted publishing supports')
  const jobPermissions = /^ {4}permissions:\n((?: {6}.+\n)+)/m.exec(`${text}\n`)?.[1].trim().split('\n').map(line => line.trim()).sort()
  expect(JSON.stringify(jobPermissions) === '["contents: read","id-token: write"]' && (text.match(/^ *permissions:/gm) ?? []).length === 2 && (text.match(/: write\b/g) ?? []).length === 1,
    'the job permissions must be id-token: write and contents: read, and no permission may be write but id-token')

  expect(JSON.stringify([...text.matchAll(/\$\{\{\s*(.*?)\s*\}\}/g)].map(match => match[1])) === '["github.ref_name"]', 'the only expression must be github.ref_name, so no secret or input reaches a step')
  expect(!/token|secret|_auth|password|--otp/i.test(text.replace('id-token: write', '')), 'no secret, token or auth setting may appear')

  const uses = publish.filter(line => /^\s*(?:- )?uses:/.test(line))
  expect(uses.length >= 2 && uses.every(line => /^ *(?:- )?uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(line)), 'every action must be pinned by a full 40-digit commit sha')
  const checkout = steps.find(step => usesOf(step)?.startsWith('actions/checkout@'))
  expect(checkout !== undefined && /^ {10}fetch-depth: 0$/m.test(checkout), 'checkout must take the whole history (fetch-depth: 0), which the commit-refs test needs')
  expect(checkout !== undefined && /^ {10}persist-credentials: false$/m.test(checkout), 'checkout must not keep the GitHub credential (persist-credentials: false)')
  const setup = steps.find(step => usesOf(step)?.startsWith('actions/setup-node@'))
  expect(setup !== undefined && /^ {10}registry-url: https:\/\/registry\.npmjs\.org$/m.test(setup), 'setup-node must name the registry (registry-url)')
  expect(setup !== undefined && /^ {10}package-manager-cache: false$/m.test(setup) && !/^ {10}cache:/m.test(setup), 'setup-node must not restore a dependency cache into a release')

  const publishers = lines.filter(line => PUBLISH_TOOL.test(line) && PUBLISH_WORD.test(line))
  expect(publishers.length === 1 && publishers[0] === '      - run: npm publish --provenance', 'npm publish --provenance must be the only publish command: nothing is published without provenance or by another path')
  expect(runs.includes('npm --version'), 'it must print the npm version')
  const [npmAt, guardAt, installAt, publishAt] = [runs.indexOf('npm install -g npm@11'), runs.findIndex(run => run?.includes('$TAG')), runs.indexOf('npm ci'), runs.indexOf('npm publish --provenance')]
  expect(npmAt >= 0 && npmAt < guardAt && guardAt < installAt && installAt < publishAt && publishAt === runs.length - 1,
    'the order must be npm 11, the tag guard, npm ci, then npm publish last, so a wrong tag stops before anything is installed')
  expect(steps.some(step => runOf(step)?.includes('$TAG') && step.includes('          TAG: ${{ github.ref_name }}')), 'the tag guard must read the tag from github.ref_name')

  return [...problems, ...guardProblems(runs.find(run => run?.includes('$TAG')))]
}

/** A condition on matrix values alone holds on a release tag as it does on any push. */
const MATRIX_CONDITION = /^matrix\.[\w-]+ == '[^']*'(?: && matrix\.[\w-]+ == '[^']*')*$/

/** What ci.yml must be for the release to call it, with no key or condition that lets the call succeed past a failed or skipped check. */
const ciProblemsOf = (ci, workflow) => {
  const problems = []
  const expect = (ok, message) => {
    if (!ok) problems.push(message)
  }
  const lines = codeLines(ci)
  const on = topBlock(lines, 'on') ?? ''
  const [, releaseTags] = /\n {4}tags:\n( {6}- .+)/.exec(topBlock(codeLines(workflow), 'on'))

  expect(on.split('\n').includes('  workflow_call:'), 'ci.yml must be callable (workflow_call), or publish.yml cannot run it')
  expect(on.includes(`\n    tags-ignore:\n${releaseTags}`), 'ci.yml must leave the release tags to publish.yml: two runs of it on one tag share a concurrency group, and one cancels the other')
  expect(!lines.some(line => line.includes('continue-on-error')), 'ci.yml must have no continue-on-error, which lets a failed check count as passed')
  expect(!lines.some(line => /^ {4}["']?if["']?\s*:/.test(line)), 'ci.yml must have no job condition: a skipped job does not fail the call, so the release would publish without it')
  const conditions = lines.flatMap(line => /^(?: {6}- | {8})["']?if["']?\s*:\s*(.*)$/.exec(line)?.slice(1) ?? [])
  expect(conditions.every(condition => MATRIX_CONDITION.test(condition)), 'every step condition in ci.yml must read matrix values only, so a release tag skips no check')
  return problems
}

const edit = (from, to) => workflow => {
  assert.equal(workflow.split(from).length, 2, `${JSON.stringify(from)} must occur exactly once in the workflow`)
  return workflow.replace(from, () => to)
}

/** Each mutation breaks one property of the workflow, and the property it breaks has to be the one named. */
const MUTATIONS = [
  ['a manual trigger', edit('      - "v*"\n', '      - "v*"\n  workflow_dispatch:\n'), 'pushed tag matching v*'],
  ['a push of any ref', edit('    tags:\n      - "v*"\n', ''), 'pushed tag matching v*'],
  ['a branch filter beside the tag filter', edit('      - "v*"\n', '      - "v*"\n    branches:\n      - main\n'), 'pushed tag matching v*'],
  ['a pull request trigger', edit('on:\n  push:', 'on:\n  pull_request:\n  push:'), 'pushed tag matching v*'],
  ['id-token write for the whole workflow', edit('permissions:\n  contents: read\n\njobs:', 'permissions:\n  contents: read\n  id-token: write\n\njobs:'), 'workflow-wide permissions'],
  ['write-all for the whole workflow', edit('permissions:\n  contents: read\n\njobs:', 'permissions: write-all\n\njobs:'), 'workflow-wide permissions'],
  ['contents write on the job', edit('      id-token: write\n      contents: read\n', '      id-token: write\n      contents: write\n'), 'job permissions'],
  ['no id-token on the job', edit('      id-token: write\n', ''), 'job permissions'],
  ['another permission on the job', edit('      contents: read\n    steps:', '      contents: read\n      packages: write\n    steps:'), 'job permissions'],
  ['a third job', workflow => `${workflow}\n  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n`, 'the jobs must be checks and publish'],
  ['a publish that does not wait for the checks', edit('    needs: checks\n', ''), 'must need checks'],
  ['a publish that runs whatever the checks did', edit('    needs: checks\n', '    needs: checks\n    if: always()\n'), 'publish job keys must be only'],
  ['a publish that runs after a failed check', edit('    needs: checks\n', '    needs: checks\n    if: ${{ !cancelled() }}\n'), 'publish job keys must be only'],
  ['a checks job that runs less than ci.yml', edit('    uses: ./.github/workflows/ci.yml\n', '    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n'), 'must call ci.yml'],
  ['a checks job that can be skipped', edit('    uses: ./.github/workflows/ci.yml\n', '    if: false\n    uses: ./.github/workflows/ci.yml\n'), 'must call ci.yml'],
  ['a self-hosted runner', edit('runs-on: ubuntu-latest', 'runs-on: self-hosted'), 'GitHub-hosted runner'],
  ['a publish without the provenance flag', edit('- run: npm publish --provenance', '- run: npm publish'), 'only publish command'],
  ['provenance turned off', edit('- run: npm publish --provenance', '- run: npm publish --provenance=false'), 'only publish command'],
  ['a stage in place of the publish', edit('- run: npm publish --provenance', '- run: npm stage publish'), 'only publish command'],
  ['a second publish', edit('      - run: npm publish --provenance\n', '      - run: npm publish --provenance\n      - run: npm publish\n'), 'only publish command'],
  ['a publish by another tool', edit('      - run: npm publish --provenance\n', '      - run: npm publish --provenance\n      - run: pnpm publish\n'), 'only publish command'],
  ['a secret in the environment', edit('          TAG: ${{ github.ref_name }}\n', '          TAG: ${{ github.ref_name }}\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n'), 'only expression'],
  ['a literal token', edit('          TAG: ${{ github.ref_name }}\n', '          TAG: ${{ github.ref_name }}\n          NPM_TOKEN: abc\n'), 'no secret, token or auth'],
  ['an auth setting', edit('      - run: npm ci\n', '      - run: npm ci\n      - run: npm config set //registry.npmjs.org/:_auth abc\n'), 'no secret, token or auth'],
  ['the tag read from another ref', edit('TAG: ${{ github.ref_name }}', 'TAG: ${{ github.ref }}'), 'only expression'],
  ['an action pinned by a tag', edit('@3d3c42e5aac5ba805825da76410c181273ba90b1', '@v7'), 'full 40-digit commit sha'],
  ['an action pinned by a short sha', edit('@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce', '@8fccf151'), 'full 40-digit commit sha'],
  ['an unpinned local-style action', edit('      - run: npm ci\n', '      - uses: ./.github/actions/install\n      - run: npm ci\n'), 'full 40-digit commit sha'],
  ['a shallow checkout', edit('          fetch-depth: 0\n', '          fetch-depth: 1\n'), 'whole history'],
  ['a checkout with no depth', edit('          fetch-depth: 0\n', ''), 'whole history'],
  ['a checkout that keeps the credential', edit('          persist-credentials: false\n', ''), 'persist-credentials'],
  ['no registry', edit('          registry-url: https://registry.npmjs.org\n', ''), 'registry-url'],
  ['a dependency cache', edit('          package-manager-cache: false\n', '          cache: npm\n'), 'dependency cache'],
  ['no npm 11', edit('      - run: npm install -g npm@11\n', ''), 'the order must be'],
  ['no npm version printed', edit('      - run: npm --version\n', ''), 'print the npm version'],
  ['no install before the publish', edit('      - run: npm ci\n', ''), 'the order must be'],
  ['the publish before the install', workflow => `${edit('      - run: npm ci\n', '')(workflow)}      - run: npm ci\n`, 'the order must be'],
  ['no tag guard', workflow => workflow.replace(/ {6}- name: the tag is[\s\S]*?(?= {6}- run: npm ci)/, ''), 'no tag guard'],
  ['a guard that accepts a different tag', edit('!= "v$version"', '== "v$version"'), 'the tag guard'],
  ['a guard that does not fail', edit('            exit 1\n', '            exit 0\n'), 'the tag guard'],
  ['a guard that forgets the v', edit('"v$version"', '"$version"'), 'the tag guard'],
  ['a guard that strips the v from the tag', edit('[ "$TAG" != "v$version" ]', '[ "${TAG#v}" != "$version" ]'), 'the tag guard'],
  ['continue-on-error on the tag guard', edit('        env:\n          TAG: ${{ github.ref_name }}\n', '        continue-on-error: true\n        env:\n          TAG: ${{ github.ref_name }}\n'), 'step keys must be only'],
  ['if: false on the tag guard', edit('        env:\n          TAG: ${{ github.ref_name }}\n', '        if: false\n        env:\n          TAG: ${{ github.ref_name }}\n'), 'step keys must be only'],
  ['continue-on-error on the job', edit('    timeout-minutes: 15\n', '    timeout-minutes: 15\n    continue-on-error: true\n'), 'job keys must be only'],
  ['a default shell for the workflow', edit('permissions:\n  contents: read\n\njobs:', 'permissions:\n  contents: read\n\ndefaults:\n  run:\n    shell: sh\n\njobs:'), 'top-level keys must be only'],
]

/** Each mutation breaks one property of ci.yml that the release relies on, and the property it breaks has to be the one named. */
const CI_MUTATIONS = [
  ['ci.yml that cannot be called', edit('  workflow_call:\n', ''), 'must be callable'],
  ['ci.yml running release tags itself', edit('    tags-ignore:\n      - "v*"\n', ''), 'leave the release tags'],
  ['ci.yml ignoring other tags instead', edit('      - "v*"\n', '      - "v0*"\n'), 'leave the release tags'],
  ['a forgiven job', edit('    name: node ${{ matrix.node }} on ${{ matrix.os }}\n', '    name: node ${{ matrix.node }} on ${{ matrix.os }}\n    continue-on-error: true\n'), 'continue-on-error'],
  ['a forgiven step', edit('        run: npm run coverage\n', '        continue-on-error: true\n        run: npm run coverage\n'), 'continue-on-error'],
  ['a job skipped on a tag', edit('    name: dsh-llm ${{ matrix.dsh-llm }}\n', "    name: dsh-llm ${{ matrix.dsh-llm }}\n    if: github.ref_type != 'tag'\n"), 'no job condition'],
  ['a step skipped on a tag', edit("floor allows\n        if: matrix.os == 'ubuntu-latest' && matrix.node == '24.x'\n", "floor allows\n        if: github.ref_type != 'tag'\n"), 'every step condition'],
]

test('the release workflow publishes with provenance on a version tag, only after ci.yml, with no stored credential, from the whole history, and refuses a tag that is not the version', () => {
  assert.deepEqual(problemsOf(readWorkflow()), [])
})

test('each property of the release workflow fails on a workflow that breaks it', () => {
  const workflow = readWorkflow()
  for (const [name, mutate, expected] of MUTATIONS) {
    const problems = problemsOf(mutate(workflow))
    assert.ok(problems.some(problem => problem.includes(expected)), `${name}: expected a problem naming "${expected}", got ${JSON.stringify(problems)}`)
  }
})

test('ci.yml, as the release calls it, has no key or condition that forgives or skips a check', () => {
  const ci = readWorkflow('ci.yml')
  const workflow = readWorkflow()
  assert.deepEqual(ciProblemsOf(ci, workflow), [])
  for (const [name, mutate, expected] of CI_MUTATIONS) {
    const problems = ciProblemsOf(mutate(ci), workflow)
    assert.ok(problems.some(problem => problem.includes(expected)), `${name}: expected a problem naming "${expected}", got ${JSON.stringify(problems)}`)
  }
})

test('the tag guard lets through the tag of the package.json version and nothing else', () => {
  const script = runOf(stepsOf(publishJob(codeLines(readWorkflow()))).find(step => runOf(step)?.includes('$TAG')))
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(acceptsTag(script, `v${version}`, version), true)
  for (const tag of [version, `${version}-rc.1`, `v${version}.1`, '']) assert.equal(acceptsTag(script, tag, version), false, tag)
})

/** What the docs must say for the one-time setup on npmjs.com to match the workflow: the owner and repository package.json names, the file, and the command. */
const docsProblems = (docs, repositoryUrl) => {
  const match = /^git\+https:\/\/github\.com\/([^/]+)\/([^/]+)\.git$/.exec(repositoryUrl)
  if (match === null) return [`repository.url ${repositoryUrl} is not a git+https GitHub URL, which npm needs to match the workflow`]
  const [, owner, repository] = match
  const command = runOf(stepsOf(publishJob(codeLines(readWorkflow()))).at(-1))
  return [owner, repository, WORKFLOW_FILE, '.github/workflows/publish.yml', command].filter(fact => !docs.includes(fact)).map(fact => `docs/development.md does not name ${fact}`)
}

test('docs/development.md names the owner, the repository and the workflow file npm matches, and the command the workflow runs', () => {
  const { repository } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const docs = readFileSync(join(ROOT, 'docs', 'development.md'), 'utf8')
  assert.deepEqual(docsProblems(docs, repository.url), [])
  const [, owner, name] = /github\.com\/([^/]+)\/([^/]+)\.git$/.exec(repository.url)
  assert.deepEqual(docsProblems(docs.replaceAll(owner, 'someone'), repository.url), [`docs/development.md does not name ${owner}`])
  assert.deepEqual(docsProblems(docs.replaceAll(name, 'elsewhere'), repository.url), [`docs/development.md does not name ${name}`])
  assert.deepEqual(docsProblems(docs.replaceAll(WORKFLOW_FILE, 'release.yml'), repository.url), [`docs/development.md does not name ${WORKFLOW_FILE}`, 'docs/development.md does not name .github/workflows/publish.yml'])
  assert.deepEqual(docsProblems(docs, 'https://example.com/x.git'), ['repository.url https://example.com/x.git is not a git+https GitHub URL, which npm needs to match the workflow'])
})
