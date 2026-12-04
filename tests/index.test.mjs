/**
 * The plugin entry: what it registers with the harness, under which route, with which config, and what
 * unloading it does. The harness context is a fake that runs `effect` once and keeps its cleanup.
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import apply, * as entry from '../src/index.ts'
import { ClaudeBridgeAdapter } from '../src/adapter.ts'

const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const harness = () => {
  const events = []
  const registrations = []
  const cleanups = []
  const context = {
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
  return { context, events, registrations, cleanups }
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
