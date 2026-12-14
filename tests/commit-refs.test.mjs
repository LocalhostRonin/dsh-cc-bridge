/**
 * A commit the docs or the tests cite has to be in the history this checkout holds, so rewriting history cannot leave a citation
 * naming a commit nobody can fetch.
 *
 * Cited: the word "commit" followed by an id of 7 to 40 hex digits, in the Markdown files and in the comments of tests/*.test.mjs,
 * and the bridgeCommit of every run in docs/live-compat.json. Each must resolve to a commit that is an ancestor of HEAD.
 * Without the git history (an unpacked archive, a shallow clone) the citations cannot be checked, so the tests fail there, and CI
 * checks out with fetch-depth: 0.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')

const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' })

const COMMIT_PHRASE = /\b[Cc]ommit ([0-9a-f]{7,40})\b/g
const isComment = line => /^\s*(?:\/\/|\/\*|\*)/.test(line)

const phrasesIn = (text, { commentsOnly }) => text.split('\n').flatMap((line, index) =>
  commentsOnly && !isComment(line) ? [] : Array.from(line.matchAll(COMMIT_PHRASE), match => ({ id: match[1], line: index + 1 })))

const citations = () => {
  const listed = git(ROOT, 'ls-files', '-z', '--', '*.md', 'tests/*.test.mjs')
  assert.equal(listed.status, 0, listed.stderr)
  const phrases = listed.stdout.split('\0').filter(Boolean).flatMap(file =>
    phrasesIn(readFileSync(join(ROOT, file), 'utf8'), { commentsOnly: file.endsWith('.mjs') }).map(({ id, line }) => ({ id, at: `${file}:${line}` })))
  const { results } = JSON.parse(readFileSync(join(ROOT, 'docs', 'live-compat.json'), 'utf8'))
  return [...phrases, ...results.map((result, index) => ({ id: result.bridgeCommit, at: `docs/live-compat.json results[${index}].bridgeCommit` }))]
}

const unreachable = (cited, cwd) => cited.filter(({ id }) => {
  const resolved = git(cwd, 'rev-parse', '--verify', '--quiet', `${id}^{commit}`)
  return resolved.status !== 0 || git(cwd, 'merge-base', '--is-ancestor', resolved.stdout.trim(), 'HEAD').status !== 0
})

test('the tests run in a git checkout of their own, since the commits the docs cite can only be checked there', () => {
  const top = git(ROOT, 'rev-parse', '--show-toplevel')
  const advice = 'Run the tests in a git clone with its whole history (in CI, actions/checkout with fetch-depth: 0).'
  assert.equal(top.status, 0, `${ROOT} is not in a git checkout. ${advice}`)
  assert.equal(realpathSync(top.stdout.trim()), realpathSync(ROOT), `${ROOT} sits inside another repository's checkout. ${advice}`)
})

test('every commit the docs and the tests cite is an ancestor of HEAD', () => {
  const missing = unreachable(citations(), ROOT).map(({ id, at }) => `${at} cites ${id}, which is not an ancestor of HEAD`)
  const shallow = git(ROOT, 'rev-parse', '--is-shallow-repository').stdout.trim() === 'true'
  assert.deepEqual(missing, [], shallow ? 'This checkout is shallow, so a commit it lacks may only be out of reach: fetch the whole history (in CI, actions/checkout with fetch-depth: 0).' : undefined)
})

test('a citation is the word commit and an id of 7 to 40 hex digits, read in Markdown prose and in test comments, and nothing else', () => {
  const prose = [
    'Tested on Haiku 5.5 (commit 0123abc).',
    'Commit 0123456789abcdef0123456789abcdef01234567 began it.',
    'Too short: commit abcdef. Too long: commit 0123456789abcdef0123456789abcdef012345678. Not the word: committed 0123abc.',
    'A lockfile hash such as sha512-0123456789abcdef is not one.',
  ].join('\n')
  assert.deepEqual(phrasesIn(prose, { commentsOnly: false }), [{ id: '0123abc', line: 1 }, { id: '0123456789abcdef0123456789abcdef01234567', line: 2 }])

  const source = ['  * the fix is in commit 0123abc', "assert.equal(readme('commit 0123abc'), 'ok')", '// see commit 4567def', "const id = 'commit 89abcde'"].join('\n')
  assert.deepEqual(phrasesIn(source, { commentsOnly: true }), [{ id: '0123abc', line: 1 }, { id: '4567def', line: 3 }])
})

test('a cited commit that is gone, or on a branch HEAD does not contain, is unreachable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-citations-'))
  try {
    const run = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim()
    run('init', '--quiet')
    run('commit', '--quiet', '--allow-empty', '-m', 'base')
    const base = run('rev-parse', 'HEAD')
    run('checkout', '--quiet', '-b', 'side')
    run('commit', '--quiet', '--allow-empty', '-m', 'side')
    const side = run('rev-parse', 'HEAD')
    run('checkout', '--quiet', '--detach', base)

    const cited = [base, base.slice(0, 7), side, side.slice(0, 7), '0'.repeat(40)].map(id => ({ id, at: 'x' }))
    assert.deepEqual(unreachable(cited, dir).map(({ id }) => id), [side, side.slice(0, 7), '0'.repeat(40)])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
