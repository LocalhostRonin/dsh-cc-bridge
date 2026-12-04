/**
 * The comment rule, run through ESLint's Linter against source text.
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Linter } from 'eslint'
import tseslint from 'typescript-eslint'
import noUnlistedComments from '../lint/no-unlisted-comments.mjs'

const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const ROOT = resolve(import.meta.dirname, '..')

const lint = (code, allowlist = [], filename = 'src/sample.ts') => new Linter({ cwd: ROOT, configType: 'flat' }).verify(code, [{
  files: ['src/**/*.ts'],
  languageOptions: { parser: tseslint.parser },
  linterOptions: { noInlineConfig: true },
  plugins: { local: { rules: { 'no-unlisted-comments': noUnlistedComments } } },
  rules: { 'local/no-unlisted-comments': ['error', { allowlist }] },
}], { filename }).filter(message => message.ruleId === 'local/no-unlisted-comments')

const entry = (text, file = 'src/sample.ts') => ({ file, text, reason: 'exported API doc' })

test('a comment that is not on the allowlist is an error, whatever its form', () => {
  const code = [
    '// a line comment',
    '/* a block comment */',
    '/** a doc comment */',
    'export const a = 1 // a trailing comment',
    'export const b = [ /* in an expression */ 2 ]',
    '// @ts-expect-error a directive is a comment like any other',
    '// eslint-disable-next-line no-console',
    'export const c = 3',
  ].join('\n')
  const found = lint(code)
  assert.deepEqual(found.map(message => message.line), [1, 2, 3, 4, 5, 6, 7])
  for (const message of found) {
    assert.equal(message.severity, 2)
    assert.match(message.message, /Fix the root cause: rename, extract, or pin the behaviour in a test whose name states it/)
    assert.match(message.message, /lint\/comment-allowlist\.json/)
  }
})

test('source with no comments passes', () => {
  assert.deepEqual(lint('export const a = "// not a comment"\nexport const b = `/* nor this */`\n'), [])
})

test('an allowlisted comment passes, compared with its markers and whitespace set aside', () => {
  const code = [
    'export interface Config {',
    '  /**',
    '   * Working   directory the child',
    '   * runs in.',
    '   */',
    '  cwd?: string',
    '  // Second one.',
    '  other?: string',
    '}',
  ].join('\n')
  assert.deepEqual(lint(code, [entry('Working directory the child runs in.'), entry('Second one.')]), [])
})

test('an allowlist entry covers its own file only', () => {
  const code = '/** Working directory the child runs in. */\nexport const cwd = 1\n'
  const listed = [entry('Working directory the child runs in.', 'src/config.ts')]
  assert.deepEqual(lint(code, listed, 'src/config.ts'), [])
  assert.equal(lint(code, listed, 'src/adapter.ts').length, 1)
})

test('an entry covers one comment: the same text written twice needs two entries', () => {
  const code = '// same\n// same\nexport const a = 1\n'
  assert.equal(lint(code, [entry('same')]).length, 1)
  assert.deepEqual(lint(code, [entry('same'), entry('same')]), [])
})

test('an allowlist entry whose comment is gone is an error, so the list cannot rot', () => {
  const found = lint('export const a = 1\n', [entry('A comment that was deleted.')])
  assert.equal(found.length, 1)
  assert.match(found[0].message, /not in it: "A comment that was deleted\."/)
  assert.match(found[0].message, /Remove the entry/)
})

test('a stale entry is reported next to the comment that replaced it', () => {
  const found = lint('// the new wording\nexport const a = 1\n', [entry('the old wording')])
  assert.equal(found.length, 2)
  assert.match(found.map(message => message.message).join('\n'), /Remove the entry/)
  assert.match(found.map(message => message.message).join('\n'), /Fix the root cause/)
})

test('more than 4 entries is an error even when every one matches', () => {
  const texts = ['one', 'two', 'three', 'four', 'five']
  const code = `${texts.map(text => `// ${text}`).join('\n')}\nexport const a = 1\n`
  assert.equal(lint(code, texts.slice(0, 4).map(text => entry(text))).length, 1, 'the fifth comment is unlisted')
  const found = lint(code, texts.map(text => entry(text)))
  assert.equal(found.length, 1)
  assert.match(found[0].message, /lists 5 comments; the cap is 4/)
})

test('an allowlist entry without a reason is refused', () => {
  assert.throws(
    () => lint('export const a = 1\n', [{ file: 'src/sample.ts', text: 'x' }]),
    /reason/,
  )
})

test('the shipped allowlist names existing files, each with a reason, and stays under the cap', () => {
  const shipped = JSON.parse(readFileSync(join(ROOT, 'lint/comment-allowlist.json'), 'utf8'))
  assert.ok(shipped.length <= 4)
  for (const { file, reason } of shipped) {
    assert.ok(existsSync(join(ROOT, file)), `${file} is on the allowlist but does not exist`)
    assert.ok(reason.trim() !== '', `${file} has an entry with no reason`)
  }
})
