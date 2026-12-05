/**
 * The plugin entry: what it registers with the harness, under which route, with which config, and what
 * unloading it does. The harness context is a fake that runs `effect` once and keeps its cleanup.
 *
 * Run with: node --experimental-test-module-mocks --test tests/index.test.mjs
 */

import { test as nodeTest, mock } from 'node:test'
import assert from 'node:assert/strict'
import { FakeQuery } from './support/fake-query.mjs'

const queries = []

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: () => {
      const fake = new FakeQuery()
      queries.push(fake)
      return fake
    },
  },
})

const entry = await import('../src/index.ts')
const { ClaudeBridgeAdapter } = await import('../src/adapter.ts')
const apply = entry.default

const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const harness = () => {
  const events = []
  const registrations = []
  const cleanups = []
  const logged = []
  const context = {
    logger: { info: (...args) => { logged.push(args) } },
    effect: setup => { cleanups.push(setup()) },
    llm: {
      registerAdapter: (providers, adapter) => {
        const original = adapter.dispose.bind(adapter)
        const registration = { providers, adapter, disposed: undefined }
        adapter.dispose = () => {
          events.push('dispose')
          registration.disposed = original()
          return registration.disposed
        }
        registrations.push(registration)
        events.push('register')
        return () => { events.push('release') }
      },
    },
  }
  return { context, events, registrations, cleanups, logged }
}

test('the entry names the plugin, injects llm, and exports apply as its default', () => {
  assert.equal(entry.name, 'claude-bridge')
  assert.deepEqual(entry.inject, ['llm'])
  assert.equal(entry.PROVIDER, 'claude-bridge')
  assert.equal(entry.default, entry.apply)
  assert.equal(entry.default, apply)
  assert.equal(entry.ClaudeBridgeAdapter, ClaudeBridgeAdapter)
})

test('apply registers one adapter under the claude-bridge route, and only registers', () => {
  const { context, events, registrations } = harness()
  apply(context)
  assert.deepEqual(events, ['register'])
  assert.equal(registrations.length, 1)
  assert.deepEqual(registrations[0].providers, ['claude-bridge'])
  assert.ok(registrations[0].adapter instanceof ClaudeBridgeAdapter)
})

test('the config handed to apply reaches the adapter it registers', async () => {
  const windowOf = async config => {
    const { context, registrations } = harness()
    if (config === undefined) apply(context)
    else apply(context, config)
    const resolved = await registrations[0].adapter.resolveModel('claude-bridge', 'claude-opus-4-6')
    return resolved.context.contextWindow
  }
  assert.equal(await windowOf(undefined), 200_000)
  assert.equal(await windowOf({}), 200_000)
  assert.equal(await windowOf({ longContext: true }), 1_000_000)
})

test('unloading releases the route before it disposes the adapter, and the disposal settles', async () => {
  const { context, events, registrations, cleanups } = harness()
  apply(context)
  assert.equal(cleanups.length, 1)
  assert.equal(typeof cleanups[0], 'function')
  cleanups[0]()
  assert.deepEqual(events, ['register', 'release', 'dispose'])
  assert.ok(registrations[0].disposed instanceof Promise)
  await registrations[0].disposed
})

test('the decision of a tool-path call goes to the harness log at info level, as the adapter words it', async () => {
  const { context, registrations, logged } = harness()
  apply(context)
  const tool = { name: 'alpha', description: 'the alpha tool', parameters: { type: 'object', properties: {}, additionalProperties: false } }
  const turn = (async () => {
    for await (const chunk of registrations[0].adapter.stream({
      provider: 'claude-bridge', model: 'claude-haiku-4-5', sessionId: 'session-6f1e4a9c', tools: [tool],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
    })) void chunk
  })()
  const query = queries.at(-1)
  query.pushText('ok')
  query.pushClean()
  await turn
  assert.deepEqual(logged, [['%s', 'claude-bridge session: mode=fresh reason=no-record session=6f1e4a9c']])
  await registrations[0].adapter.dispose()
})
