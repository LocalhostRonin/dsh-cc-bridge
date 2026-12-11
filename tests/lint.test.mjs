/**
 * The comment rule, run through ESLint's Linter against source text, and the shipped config's reach.
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { ESLint, Linter } from 'eslint'
import ts from 'typescript'
import tseslint from 'typescript-eslint'
import noStackedDocBlocks from '../lint/no-stacked-doc-blocks.mjs'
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

const lintStacked = (code, filename = 'tests/sample.test.mjs') => new Linter({ cwd: ROOT, configType: 'flat' }).verify(code, [{
  files: ['**/*.mjs'],
  plugins: { local: { rules: { 'no-stacked-doc-blocks': noStackedDocBlocks } } },
  rules: { 'local/no-stacked-doc-blocks': 'error' },
}], { filename })

const entry = (text, file = 'src/sample.ts') => ({ file, text, reason: 'exported API doc' })

// The shipped config with type information switched off, so source text can be linted under a file name that does not exist.
const shipped = new ESLint({ cwd: ROOT, overrideConfig: [{ files: ['src/**/*'], ...tseslint.configs.disableTypeChecked }] })
const lintShipped = async (code, filePath) => (await shipped.lintText(code, { filePath }))[0].messages

// The same with the scripts' type-aware rules off, for the process.kill confinement of scripts/live-compat/.
const shippedScripts = new ESLint({ cwd: ROOT, overrideConfig: [{ files: ['scripts/**/*'], ...tseslint.configs.disableTypeChecked }] })
const lintKills = async (code, filePath) => (await shippedScripts.lintText(code, { filePath }))[0].messages.map(message => message.ruleId)

const compiledFromSrc = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-tsc-'))
  try {
    mkdirSync(join(dir, 'src'))
    for (const extension of ['ts', 'tsx', 'd.ts', 'mts', 'd.mts', 'cts', 'd.cts', 'js', 'mjs', 'cjs', 'jsx']) {
      writeFileSync(join(dir, 'src', `probe-${extension.replace('.', '-')}.${extension}`), '')
    }
    const { config } = ts.readConfigFile(join(ROOT, 'tsconfig.json'), ts.sys.readFile)
    return ts.parseJsonConfigFileContent(config, ts.sys, dir).fileNames.map(name => basename(name))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const compiledFromLiveCompat = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-tsc-'))
  try {
    mkdirSync(join(dir, 'nested', 'deep'), { recursive: true })
    for (const folder of ['.', 'nested', 'nested/deep']) {
      for (const extension of ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs']) writeFileSync(join(dir, folder, `probe.${extension}`), '')
    }
    const { config } = ts.readConfigFile(join(ROOT, 'scripts', 'live-compat', 'tsconfig.json'), ts.sys.readFile)
    return ts.parseJsonConfigFileContent(config, ts.sys, dir).fileNames.map(name => name.slice(dir.length + 1)).sort()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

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

test('every file tsc compiles from src/ gets the comment rule, the timer ban and type-aware parsing', async () => {
  const compiled = compiledFromSrc()
  assert.ok(compiled.length > 0)
  const eslint = new ESLint({ cwd: ROOT })
  for (const name of compiled) {
    const config = await eslint.calculateConfigForFile(join(ROOT, 'src', name))
    assert.ok(config, `src/${name} is compiled by tsc but ESLint has no config for it`)
    for (const rule of ['local/no-unlisted-comments', 'no-restricted-syntax', 'no-restricted-imports']) {
      assert.equal(config.rules[rule]?.[0], 2, `${rule} is not an error on src/${name}`)
    }
    assert.equal(config.languageOptions.parserOptions.projectService, true, `src/${name} is not parsed with type information`)
    assert.equal(config.linterOptions.noInlineConfig, true, `src/${name} may switch rules off inline`)
  }
})

test('a comment and a setTimeout in src .ts, .tsx, .mts and .cts files are both errors', async () => {
  const code = '// hidden note\nexport const defer = (): void => { setTimeout(() => {}, 1) }\n'
  for (const extension of ['ts', 'tsx', 'mts', 'cts']) {
    const found = await lintShipped(code, `src/probe.${extension}`)
    assert.deepEqual(
      found.map(message => [message.ruleId, message.line, message.severity]),
      [['local/no-unlisted-comments', 1, 2], ['no-restricted-syntax', 2, 2]],
      `.${extension}`,
    )
  }
})

test('the timers modules are banned however they are imported with a literal specifier', async () => {
  const banned = [
    ["import { scheduler } from 'node:timers/promises'\nexport const wait = scheduler\n", 'no-restricted-imports'],
    ["import * as timers from 'timers'\nexport const wait = timers\n", 'no-restricted-imports'],
    ["export * from 'node:timers/promises'\n", 'no-restricted-imports'],
    ...[
      "import('node:timers')",
      "import('timers')",
      'import("node:timers/promises")',
      "import('timers/promises')",
      'import(`node:timers/promises`)',
      "import(('timers'))",
    ].map(call => [`export const load = async (): Promise<unknown> => await ${call}\n`, 'no-restricted-syntax']),
  ]
  for (const file of ['src/probe.ts', 'src/session.ts']) {
    for (const [code, ruleId] of banned) {
      assert.deepEqual((await lintShipped(code, file)).map(message => message.ruleId), [ruleId], `${file}: ${code.trim()}`)
    }
  }
})

test('importing a module that is not a timers module is allowed', async () => {
  for (const call of ["import('node:fs')", "import('./timers.js')", "import('node:timers-extra')"]) {
    const code = `export const load = async (): Promise<unknown> => await ${call}\n`
    assert.deepEqual(await lintShipped(code, 'src/probe.ts'), [], call)
  }
})

test('timers reached without an import statement are errors: AbortSignal.timeout, a timers name passed to a call, createRequire, getBuiltinModule', async () => {
  const banned = [
    ['export const signal = AbortSignal.timeout(5)\n', 1],
    ['export const signal = globalThis.AbortSignal.timeout(5)\n', 1],
    ["export const signal = globalThis['AbortSignal'].timeout(5)\n", 1],
    ["export const signal = AbortSignal['timeout'](5)\n", 1],
    ['export const signal = AbortSignal[`timeout`](5)\n', 1],
    ["export const signal = globalThis.AbortSignal['timeout'](5)\n", 1],
    ['export const signal = globalThis[`AbortSignal`].timeout(5)\n', 1],
    ["export const timers = require('node:timers')\n", 1],
    ["export const timers = require('timers/promises')\n", 1],
    ['export const timers = require(`node:timers/promises`)\n', 1],
    ["export const timers = process.getBuiltinModule('node:timers')\n", 2],
    ["export const timers = globalThis.process['getBuiltinModule']('timers')\n", 2],
    ["export const timers = process[`getBuiltinModule`]('timers')\n", 2],
    ["export const timers = createRequire(import.meta.url)('timers/promises')\n", 2],
    ["import { createRequire } from 'node:module'\nexport const unused = 1\n", 2],
    ['export const find = process.getBuiltinModule\n', 1],
  ]
  for (const file of ['src/probe.ts', 'src/session.ts']) {
    for (const [code, count] of banned) {
      assert.deepEqual(
        (await lintShipped(code, file)).map(message => message.ruleId).filter(ruleId => ruleId === 'no-restricted-syntax'),
        Array(count).fill('no-restricted-syntax'),
        `${file}: ${code.trim()}`,
      )
    }
  }
})

test('AbortSignal as a type, its other statics, and a call that is handed a module name that is not a timers module are allowed', async () => {
  const allowed = [
    'export const aborted = (signal: AbortSignal): boolean => signal.aborted\n',
    'export const signal = AbortSignal.abort()\n',
    "export const name = String('node:fs')\n",
    'export const load = process.getBuiltinModuleCount\n',
    "export const own = { timeout: 5 }.timeout\n",
  ]
  for (const code of allowed) {
    assert.deepEqual(await lintShipped(code, 'src/probe.ts'), [], code.trim())
  }
})

test('two doc blocks with only whitespace between them are an error, reported at the second', () => {
  const code = '/** First. */\n\n  /** Second. */\nexport const a = 1\n'
  const found = lintStacked(code)
  assert.deepEqual(found.map(message => [message.ruleId, message.line, message.severity]), [['local/no-stacked-doc-blocks', 3, 2]])
  assert.match(found[0].message, /Merge them into one block/)
  assert.equal(lintStacked('/** One. */\n/** Two. */\n/** Three. */\nexport const a = 1\n').length, 2)
})

test('doc blocks with code or another comment between them, or plain blocks, are not stacked', () => {
  for (const code of [
    '/** One. */\nexport const a = 1\n/** Two. */\nexport const b = 2\n',
    '/** One. */\n// a line comment\n/** Two. */\nexport const a = 1\n',
    '/* one */\n/* two */\nexport const a = 1\n',
    '/** One. */\n/* two */\nexport const a = 1\n',
    '/**/\n/** Two. */\nexport const a = 1\n',
  ]) assert.deepEqual(lintStacked(code), [], code)
})

test('stacked doc blocks fail the shipped config in tests/, lint/ and scripts/', async () => {
  const code = '/** One. */\n/** Two. */\nexport const a = 1\n'
  for (const filePath of ['tests/probe.test.mjs', 'lint/probe.mjs', 'scripts/probe.mjs']) {
    const found = (await lintShipped(code, filePath)).map(message => message.ruleId)
    assert.deepEqual(found, ['local/no-stacked-doc-blocks'], filePath)
  }
})

test('a signal sent with process.kill anywhere in scripts/live-compat/ but its two proven sites is an error, however it is written', async () => {
  const signalled = [
    "export const f = (pgid: number) => { try { process.kill(-pgid, 'SIGKILL') } catch { /* gone */ } }",
    'export const f = (pid: number) => process.kill(pid)',
    "export const f = (pid: number) => process['kill'](pid, 'SIGTERM')",
    'export const send = process.kill',
    'export const { kill } = process',
    "import { kill } from 'node:process'\nexport const send = kill",
    "import process from 'process'\nexport const f = (pid: number) => process.kill(pid, 0)",
  ]
  for (const code of signalled) {
    const found = await lintKills(code, 'scripts/live-compat/acp.ts')
    assert.equal(found.length, 1, code)
    assert.match(found[0], /^no-restricted-(syntax|imports)$/, code)
  }
})

test('a signal sent with process.kill is an error in a script of every extension and at any depth under scripts/live-compat/', async () => {
  const plain = "process.kill(Number(process.argv[2]), 'SIGTERM')"
  const typed = "export const f = (pid: number): void => { process.kill(pid, 'SIGTERM') }"
  const probes = {
    'scripts/live-compat/probe.ts': typed,
    'scripts/live-compat/probe.mts': typed,
    'scripts/live-compat/probe.cts': typed,
    'scripts/live-compat/probe.js': plain,
    'scripts/live-compat/probe.mjs': plain,
    'scripts/live-compat/probe.cjs': plain,
    'scripts/live-compat/nested/probe.cjs': plain,
  }
  for (const [filePath, code] of Object.entries(probes)) assert.deepEqual(await lintKills(code, filePath), ['no-restricted-syntax'], filePath)
})

test('process.kill with signal 0 only asks whether a process is there, and is allowed in scripts/live-compat/; the rule stops at that directory', async () => {
  assert.deepEqual(await lintKills('export const there = (pid: number) => process.kill(-pid, 0)', 'scripts/live-compat/acp.ts'), [])
  assert.deepEqual(await lintKills("export const f = (pid: number) => process.kill(pid, 'SIGKILL')", 'scripts/other.ts'), [])
})

test('process.kill signals from killGroup in group.ts and signalGroup in sandbox.ts and from no other function in them', async () => {
  const kill = name => `const ${name} = (pgid: number): void => { process.kill(-pgid, 'SIGKILL') }\nexport const used = ${name}`
  assert.deepEqual(await lintKills(kill('killGroup'), 'scripts/live-compat/group.ts'), [])
  assert.deepEqual(await lintKills(kill('signalGroup'), 'scripts/live-compat/sandbox.ts'), [])
  assert.deepEqual(await lintKills(kill('signalGroup'), 'scripts/live-compat/group.ts'), ['no-restricted-syntax'])
  assert.deepEqual(await lintKills(kill('killGroup'), 'scripts/live-compat/sandbox.ts'), ['no-restricted-syntax'])
  assert.deepEqual(await lintKills(kill('endGroup'), 'scripts/live-compat/group.ts'), ['no-restricted-syntax'])
})

test('tsc compiles every .ts, .mts and .cts under scripts/live-compat/ at any depth, and no script of another extension', () => {
  const folders = ['', 'nested/', 'nested/deep/']
  assert.deepEqual(compiledFromLiveCompat(), folders.flatMap(folder => ['cts', 'mts', 'ts'].map(extension => `${folder}probe.${extension}`)).sort())
})

test('every file tsc compiles under scripts/live-compat/ gets type-aware parsing, type-aware rules and the process.kill confinement', async () => {
  const eslint = new ESLint({ cwd: ROOT })
  for (const name of compiledFromLiveCompat()) {
    const config = await eslint.calculateConfigForFile(join(ROOT, 'scripts', 'live-compat', name))
    assert.ok(config, `scripts/live-compat/${name} is compiled by tsc but ESLint has no config for it`)
    for (const rule of ['@typescript-eslint/await-thenable', 'no-restricted-syntax', 'no-restricted-imports']) {
      assert.equal(config.rules[rule]?.[0], 2, `${rule} is not an error on scripts/live-compat/${name}`)
    }
    assert.equal(config.languageOptions.parserOptions.projectService, true, `scripts/live-compat/${name} is not parsed with type information`)
    assert.equal(config.linterOptions.noInlineConfig, true, `scripts/live-compat/${name} may switch rules off inline`)
  }
})

test('the process module required or imported dynamically is an error in a script of every extension and in the two functions that may signal', async () => {
  const probes = {
    'scripts/live-compat/probe.cjs': "const p = require('node:process')",
    'scripts/live-compat/probe.js': "const { kill } = require('process')",
    'scripts/live-compat/nested/probe.cjs': 'const p = require(`process`)',
    'scripts/live-compat/probe.mjs': "export const p = await import('node:process')",
    'scripts/live-compat/probe.ts': "export const p = await import('process')",
    'scripts/live-compat/probe.mts': 'export const p = await import(`node:process`)',
    'scripts/live-compat/probe.cts': "import { createRequire } from 'node:module'\nexport const p = createRequire(__filename)('node:process')",
    'scripts/live-compat/group.ts': "export const p = await import('node:process')",
    'scripts/live-compat/sandbox.ts': "export const p = await import('node:process')",
  }
  for (const [filePath, code] of Object.entries(probes)) assert.deepEqual(await lintKills(code, filePath), ['no-restricted-syntax'], filePath)
})

test('requiring or importing another module is not an error under scripts/live-compat/', async () => {
  assert.deepEqual(await lintKills("const path = require('node:path')", 'scripts/live-compat/probe.cjs'), [])
  assert.deepEqual(await lintKills("export const path = await import('node:path')", 'scripts/live-compat/probe.mjs'), [])
})
