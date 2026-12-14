/**
 * The release workflow, held offline to what makes a release safe: it runs on a version tag and on nothing else, signs in to npm
 * with its OIDC identity and holds no stored credential, can only stage a package (a maintainer approves it on npmjs.com), builds
 * from the whole history, refuses a tag that is not the version in package.json, and has no key that lets the job go on past a failing
 * step. docs/development.md names the fields npm
 * matches the workflow by, and they are held to package.json and to the file.
 *
 * What this cannot show is that npm accepts the OIDC sign-in: that needs the trusted publisher set up on npmjs.com and a real run.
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

const readWorkflow = () => readFileSync(join(ROOT, '.github', 'workflows', WORKFLOW_FILE), 'utf8')

/** The workflow's lines without comments and blank lines, so a property reads what runs and not what is said about it. */
const codeLines = workflow => workflow.split('\n').filter(line => !/^\s*#/.test(line)).map(line => line.replace(/\s+#.*$/, '')).filter(line => line.trim() !== '')

/** The lines of a top-level key, the key included, up to the next top-level key. */
const topBlock = (lines, key) => {
  const at = lines.indexOf(`${key}:`)
  if (at < 0) return undefined
  const end = lines.findIndex((line, index) => index > at && /^\S/.test(line))
  return lines.slice(at, end < 0 ? undefined : end).join('\n')
}

/** The steps of the job, each as the text after its `- `: its first line has no indent and the lines after it have eight spaces. */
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
  ['job', ['runs-on', 'timeout-minutes', 'permissions', 'steps']],
  ['step', ['name', 'uses', 'with', 'env', 'run']],
]

const keyOf = line => line.trim().split(':')[0]

/** The keys at each level of ALLOWED_KEYS, in the same order: the top-level lines, the job's lines at four spaces, a step's first line and its lines at eight. */
const keysByLevel = lines => [
  lines.filter(line => /^\S/.test(line)),
  (topBlock(lines, 'jobs') ?? '').split('\n').filter(line => /^ {4}\S/.test(line)),
  stepsOf(lines).flatMap(step => step.split('\n').filter((line, index) => index === 0 || /^ {8}\S/.test(line))),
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
  const steps = stepsOf(lines)
  const runs = steps.map(runOf)

  keysByLevel(lines).forEach((keys, level) => {
    const [name, allowed] = ALLOWED_KEYS[level]
    const refused = keys.filter(key => !allowed.includes(key))
    expect(refused.length === 0, `the ${name} keys must be only ${allowed.join(', ')}, not ${refused.join(', ')}: any other key, such as continue-on-error or if, can let the job go on past a failing step`)
  })
  expect(topBlock(lines, 'on') === 'on:\n  push:\n    tags:\n      - "v*"', 'it must run on a pushed tag matching v* and on nothing else')
  expect(topBlock(lines, 'permissions') === 'permissions:\n  contents: read', 'the workflow-wide permissions must be contents: read and nothing else')
  const jobsAt = lines.indexOf('jobs:')
  expect(jobsAt >= 0 && lines.slice(jobsAt + 1).filter(line => /^ {2}[\w-]+:$/.test(line)).length === 1, 'it must have exactly one job')
  expect(lines.includes('    runs-on: ubuntu-latest'), 'it must run on a GitHub-hosted runner, ubuntu-latest, the only kind trusted publishing supports')
  const jobPermissions = /^ {4}permissions:\n((?: {6}.+\n)+)/m.exec(`${text}\n`)?.[1].trim().split('\n').map(line => line.trim()).sort()
  expect(JSON.stringify(jobPermissions) === '["contents: read","id-token: write"]' && (text.match(/^ *permissions:/gm) ?? []).length === 2 && (text.match(/: write\b/g) ?? []).length === 1,
    'the job permissions must be id-token: write and contents: read, and no permission may be write but id-token')

  expect(JSON.stringify([...text.matchAll(/\$\{\{\s*(.*?)\s*\}\}/g)].map(match => match[1])) === '["github.ref_name"]', 'the only expression must be github.ref_name, so no secret or input reaches a step')
  expect(!/token|secret|_auth|password|--otp/i.test(text.replace('id-token: write', '')), 'no secret, token or auth setting may appear')

  const uses = lines.filter(line => /^\s*(?:- )?uses:/.test(line))
  expect(uses.length >= 2 && uses.every(line => /^ *(?:- )?uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(line)), 'every action must be pinned by a full 40-digit commit sha')
  const checkout = steps.find(step => usesOf(step)?.startsWith('actions/checkout@'))
  expect(checkout !== undefined && /^ {10}fetch-depth: 0$/m.test(checkout), 'checkout must take the whole history (fetch-depth: 0), which the commit-refs test needs')
  expect(checkout !== undefined && /^ {10}persist-credentials: false$/m.test(checkout), 'checkout must not keep the GitHub credential (persist-credentials: false)')
  const setup = steps.find(step => usesOf(step)?.startsWith('actions/setup-node@'))
  expect(setup !== undefined && /^ {10}registry-url: https:\/\/registry\.npmjs\.org$/m.test(setup), 'setup-node must name the registry (registry-url)')
  expect(setup !== undefined && /^ {10}package-manager-cache: false$/m.test(setup) && !/^ {10}cache:/m.test(setup), 'setup-node must not restore a dependency cache into a release')

  const publishers = lines.filter(line => PUBLISH_TOOL.test(line) && PUBLISH_WORD.test(line))
  expect(publishers.length === 1 && publishers[0] === '      - run: npm stage publish', 'npm stage publish must be the only publish command, so the package is only ever staged')
  expect(runs.includes('npm --version'), 'it must print the npm version')
  const [npmAt, guardAt, installAt, stageAt] = [runs.indexOf('npm install -g npm@11'), runs.findIndex(run => run?.includes('$TAG')), runs.indexOf('npm ci'), runs.indexOf('npm stage publish')]
  expect(npmAt >= 0 && npmAt < guardAt && guardAt < installAt && installAt < stageAt && stageAt === runs.length - 1,
    'the order must be npm 11, the tag guard, npm ci, then npm stage publish last, so a wrong tag stops before anything is installed')
  expect(steps.some(step => runOf(step)?.includes('$TAG') && step.includes('          TAG: ${{ github.ref_name }}')), 'the tag guard must read the tag from github.ref_name')

  return [...problems, ...guardProblems(runs.find(run => run?.includes('$TAG')))]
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
  ['a second job', workflow => `${workflow}\n  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n`, 'exactly one job'],
  ['a self-hosted runner', edit('runs-on: ubuntu-latest', 'runs-on: self-hosted'), 'GitHub-hosted runner'],
  ['a bare npm publish', edit('- run: npm stage publish', '- run: npm publish'), 'only publish command'],
  ['a bare npm publish after the stage', edit('      - run: npm stage publish\n', '      - run: npm stage publish\n      - run: npm publish\n'), 'only publish command'],
  ['a publish by another tool', edit('      - run: npm stage publish\n', '      - run: npm stage publish\n      - run: pnpm publish\n'), 'only publish command'],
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
  ['no install before the stage', edit('      - run: npm ci\n', ''), 'the order must be'],
  ['the stage before the install', edit('      - run: npm ci\n      # npm runs prepack first: lint, check, test and build.\n      - run: npm stage publish\n', '      - run: npm stage publish\n      - run: npm ci\n'), 'the order must be'],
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

test('the release workflow stages on a version tag with no stored credential, from the whole history, and refuses a tag that is not the version', () => {
  assert.deepEqual(problemsOf(readWorkflow()), [])
})

test('each property of the release workflow fails on a workflow that breaks it', () => {
  const workflow = readWorkflow()
  for (const [name, mutate, expected] of MUTATIONS) {
    const problems = problemsOf(mutate(workflow))
    assert.ok(problems.some(problem => problem.includes(expected)), `${name}: expected a problem naming "${expected}", got ${JSON.stringify(problems)}`)
  }
})

test('the tag guard lets through the tag of the package.json version and nothing else', () => {
  const script = runOf(stepsOf(codeLines(readWorkflow())).find(step => runOf(step)?.includes('$TAG')))
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(acceptsTag(script, `v${version}`, version), true)
  for (const tag of [version, `${version}-rc.1`, `v${version}.1`, '']) assert.equal(acceptsTag(script, tag, version), false, tag)
})

/** What the docs must say for the one-time setup on npmjs.com to match the workflow: the owner and repository package.json names, the file, and the command. */
const docsProblems = (docs, repositoryUrl) => {
  const match = /^git\+https:\/\/github\.com\/([^/]+)\/([^/]+)\.git$/.exec(repositoryUrl)
  if (match === null) return [`repository.url ${repositoryUrl} is not a git+https GitHub URL, which npm needs to match the workflow`]
  const [, owner, repository] = match
  return [owner, repository, WORKFLOW_FILE, '.github/workflows/publish.yml', 'npm stage publish'].filter(fact => !docs.includes(fact)).map(fact => `docs/development.md does not name ${fact}`)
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
