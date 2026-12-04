import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'

const timerMessage = 'Do not time or defer your way out of an ordering race: fix the ordering itself (await the thing, or hand it over explicitly). Bounded teardown goes through withTimeout in src/session.ts.'

// Matches the identifier, not a call, so aliases (`globalThis.setTimeout`, `const s = setImmediate`,
// `import { setTimeout as delay } from 'node:timers/promises'`) cannot slip past.
const deferral = (names, outside = '') => ({
  selector: `Identifier[name=/^(${names.join('|')})$/]${outside}`,
  message: timerMessage,
})

const deferralNames = ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'nextTick']

export default defineConfig(
  { ignores: ['lib/**'] },
  {
    files: ['src/**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
    rules: {
      eqeqeq: 'error',
      'no-console': 'error',
      'no-restricted-syntax': [
        'error',
        deferral(deferralNames),
      ],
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
      ],
    },
  },
  {
    files: ['tests/**/*.mjs'],
    extends: [js.configs.recommended],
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
