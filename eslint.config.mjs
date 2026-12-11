import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'
import commentAllowlist from './lint/comment-allowlist.json' with { type: 'json' }
import noStackedDocBlocks from './lint/no-stacked-doc-blocks.mjs'
import noUnlistedComments from './lint/no-unlisted-comments.mjs'

const timerMessage = 'Do not time or defer your way out of an ordering race: fix the ordering itself (await the thing, or hand it over explicitly). Bounded teardown goes through withTimeout in src/session.ts.'

const timersModules = ['node:timers', 'timers', 'node:timers/promises', 'timers/promises']
const timersModule = `/^(${timersModules.join('|').replaceAll('/', '\\/')})$/`

// A guard against accidents, not against a determined author. Caught: a banned name written as an identifier
// (aliases such as `const s = setImmediate` included), as a dot access, or as the key of a computed member
// access written as a string literal or a template literal with no expressions and no escape sequences
// (`globalThis['setTimeout']`). The timers modules are caught by static import and re-export
// (no-restricted-imports below), by import() with a string literal or such a template literal as specifier
// (dynamicTimersImport), and by a timers module name written as such a literal and handed to any call
// (timersNameArgument: require, createRequire(...)(...)). createRequire and getBuiltinModule are banned by
// name, and AbortSignal.timeout when AbortSignal and timeout are each written as an identifier, a dot access,
// or such a literal key (abortSignalTimeout).
// Open: a destructuring pattern with a quoted, template-literal or computed key (`const { 'setTimeout': t } =
// globalThis`, any banned name); a key built at run time (concatenation, a variable); an alias of AbortSignal
// (`const A = AbortSignal; A.timeout(1)`); import() with a specifier that is not a literal; a timer reached
// through another API (a callback API wrapped by util.promisify, say); and any other spelling, for example an
// escape sequence in a template literal, a TypeScript wrapper on a key (`'setTimeout' as const`), or a
// destructured non-computed key (`const { timeout: to } = AbortSignal`).
const deferral = (names, outside = '') => {
  const name = `/^(${names.join('|')})$/`
  return {
    selector: `:matches(Identifier[name=${name}], MemberExpression[computed=true] > Literal[value=${name}], MemberExpression[computed=true] > TemplateLiteral > TemplateElement[value.raw=${name}])${outside}`,
    message: timerMessage,
  }
}

const dynamicTimersImport = {
  selector: `ImportExpression > Literal.source[value=${timersModule}], ImportExpression > TemplateLiteral.source > TemplateElement[value.raw=${timersModule}]`,
  message: timerMessage,
}

const timersNameArgument = {
  selector: `CallExpression > Literal[value=${timersModule}], CallExpression > TemplateLiteral > TemplateElement[value.raw=${timersModule}]`,
  message: timerMessage,
}

const moduleLoaders = {
  selector: ':matches(Identifier[name=/^(createRequire|getBuiltinModule)$/], MemberExpression[computed=true] > Literal[value=/^(createRequire|getBuiltinModule)$/], MemberExpression[computed=true] > TemplateLiteral > TemplateElement[value.raw=/^(createRequire|getBuiltinModule)$/])',
  message: timerMessage,
}

const abortSignal = ':matches(Identifier[name=AbortSignal], MemberExpression[property.name=AbortSignal][computed=false], MemberExpression[property.value=AbortSignal][computed=true], MemberExpression[computed=true][property.quasis.0.value.raw=AbortSignal])'
const abortSignalTimeout = {
  selector: `MemberExpression:matches([computed=false][property.name=timeout], [computed=true][property.value=timeout], [computed=true][property.quasis.0.value.raw=timeout]) > ${abortSignal}.object`,
  message: timerMessage,
}

const deferralNames = ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'nextTick']

const killMessage = 'The harness only signals what it created and proved: process.kill is called in group.ts (killGroup, through the handle of a group it started) and in sandbox.ts (signalGroup, after the sweep proved the group), and anywhere else only as a probe with signal 0.'

// A guard against accidents, like the timers rule above. Caught: process.kill as a call, as a value (`const send = process.kill`),
// through a string-literal key, or destructured out of process, with the second argument anything but the literal 0, and
// the process module imported by name, required, or imported dynamically (its name written as a string literal or a
// template literal with no expressions and handed to any call or to import()). Open: globalThis.process, an alias of
// process, a key built at run time, a module name built at run time.
const processModules = ['node:process', 'process']
const processModule = `/^(${processModules.join('|')})$/`

// `inside` names the one function that may signal, in the file that holds it.
const processKill = (inside = '') => [
  {
    selector: `MemberExpression:matches([computed=false][object.name='process'][property.name='kill'], [computed=true][object.name='process'][property.value='kill']):not(CallExpression[arguments.1.value=0] > MemberExpression.callee)${inside === '' ? '' : `:not(VariableDeclarator[id.name='${inside}'] *)`}`,
    message: killMessage,
  },
  { selector: "VariableDeclarator[init.name='process'] > ObjectPattern > Property[key.name='kill']", message: killMessage },
  {
    selector: `CallExpression > Literal[value=${processModule}], CallExpression > TemplateLiteral > TemplateElement[value.raw=${processModule}], ImportExpression > Literal.source[value=${processModule}], ImportExpression > TemplateLiteral.source > TemplateElement[value.raw=${processModule}]`,
    message: killMessage,
  },
]

export default defineConfig(
  { ignores: ['lib/**'] },
  {
    files: ['src/**/*.{ts,tsx,mts,cts}'],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
    plugins: { local: { rules: { 'no-unlisted-comments': noUnlistedComments } } },
    rules: {
      'local/no-unlisted-comments': ['error', { allowlist: commentAllowlist }],
      eqeqeq: 'error',
      'no-console': 'error',
      'no-restricted-syntax': [
        'error',
        deferral(deferralNames),
        dynamicTimersImport,
        timersNameArgument,
        moduleLoaders,
        abortSignalTimeout,
      ],
      'no-restricted-imports': ['error', {
        paths: timersModules.map(name => ({ name, message: timerMessage })),
      }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      '@typescript-eslint/no-unnecessary-condition': ['error', { allowConstantLoopConditions: true }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
      // `begin` is async without awaiting; dropping `async` moves where a sync throw surfaces in a race-sensitive path.
      '@typescript-eslint/require-await': 'off',
      // childEnv deletes variables by name on purpose.
      '@typescript-eslint/no-dynamic-delete': 'off',
      // Three sites coerce untyped wire values; narrowing them would change the output for malformed input.
      '@typescript-eslint/no-base-to-string': 'off',
    },
  },
  {
    files: ['src/session.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        deferral(deferralNames.filter(name => name !== 'setTimeout')),
        deferral(['setTimeout'], ":not(VariableDeclarator[id.name='withTimeout'] *)"),
        dynamicTimersImport,
        timersNameArgument,
        moduleLoaders,
        abortSignalTimeout,
      ],
    },
  },
  {
    files: ['scripts/**/*.{ts,mts,cts}'],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
    plugins: { local: { rules: { 'no-stacked-doc-blocks': noStackedDocBlocks } } },
    rules: {
      'local/no-stacked-doc-blocks': 'error',
      eqeqeq: 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-confusing-void-expression': ['error', { ignoreArrowShorthand: true }],
    },
  },
  {
    files: ['scripts/live-compat/**/*.{ts,mts,cts,js,mjs,cjs}'],
    rules: {
      'no-restricted-syntax': ['error', ...processKill()],
      'no-restricted-imports': ['error', { paths: processModules.map(name => ({ name, message: killMessage })) }],
    },
  },
  { files: ['scripts/live-compat/group.ts'], rules: { 'no-restricted-syntax': ['error', ...processKill('killGroup')] } },
  { files: ['scripts/live-compat/sandbox.ts'], rules: { 'no-restricted-syntax': ['error', ...processKill('signalGroup')] } },
  {
    files: ['tests/**/*.mjs', 'lint/**/*.mjs', 'scripts/**/*.mjs'],
    extends: [js.configs.recommended],
    plugins: { local: { rules: { 'no-stacked-doc-blocks': noStackedDocBlocks } } },
    rules: { 'local/no-stacked-doc-blocks': 'error' },
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        performance: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        AbortController: 'readonly',
        setImmediate: 'readonly',
        queueMicrotask: 'readonly',
        structuredClone: 'readonly',
      },
    },
  },
)
