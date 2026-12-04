/**
 * The model catalogue and the ids the CLI is given for it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MODELS, cliModelId, contextWindowFor } from '../lib/models.js'

test('the current Claude models are listed', () => {
  const ids = MODELS.map(entry => entry.id)
  for (const id of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
    assert.ok(ids.includes(id), `${id} is missing from MODELS`)
  }
})

test('a long-context model gets the [1m] suffix only when asked', () => {
  assert.equal(cliModelId('claude-opus-5-5', true), 'claude-opus-5-5[1m]')
  assert.equal(cliModelId('claude-opus-5-5', false), 'claude-opus-5-5')
})

test('the reported window widens with the same opt-in', () => {
  assert.equal(contextWindowFor('claude-sonnet-5-5', true), 1_000_000)
  assert.equal(contextWindowFor('claude-sonnet-5-5', false), 200_000)
})

test('a model without long context keeps its bare id', () => {
  assert.equal(cliModelId('claude-haiku-4-5', true), 'claude-haiku-4-5')
})

test('every effort the CLI map accepts is advertised, so the harness lets it through', async () => {
  const { EFFORT, REASONING } = await import('../lib/models.js')
  assert.deepEqual(REASONING.efforts.map(effort => effort.id), Object.keys(EFFORT))
  assert.ok(REASONING.efforts.some(effort => effort.id === 'high'))
  assert.equal(REASONING.defaultEffort, undefined, 'a default would change callers that name no effort')
})
