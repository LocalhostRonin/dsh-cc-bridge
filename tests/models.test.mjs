/**
 * The model catalogue and the ids the CLI is given for it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MODELS, cliModelId, contextWindowFor } from '../src/models.ts'

test('the current Claude models are listed', () => {
  const ids = MODELS.map(entry => entry.id)
  for (const id of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
    assert.ok(ids.includes(id), `${id} is missing from MODELS`)
  }
})

/**
 * Measured in the Agent SDK against a subscription login, per plan
 * (pi-claude-bridge diag/CONTEXT-SIZE.md, "Served context windows").
 *
 * `[1m]` serves 1M with Extra Usage off on every plan measured:
 */
const ONE_M_BY_DEFAULT = [
  'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-sonnet-5',
  'claude-opus-4-8', 'claude-opus-4-7',
]
/** `[1m]` is rejected on a plan or credit state, or has never been measured, so it is asked for on opt-in only. */
const ONE_M_ON_OPT_IN = ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-5-5']
/** Never asked for: `[1m]` is not served, or only where nothing here can tell (fable-5 is credits-gated on Pro). */
const TWO_HUNDRED_K = ['claude-fable-5', 'claude-haiku-4-5']

test('every catalogue model has exactly one measured context decision', () => {
  const decided = [...ONE_M_BY_DEFAULT, ...ONE_M_ON_OPT_IN, ...TWO_HUNDRED_K]
  assert.deepEqual([...decided].sort(), MODELS.map(entry => entry.id).sort())
})

test('the model id asked of the CLI and the window reported follow the measured decision, per config', () => {
  const rows = []
  for (const id of ONE_M_BY_DEFAULT) for (const longContext of [false, true]) rows.push([id, longContext, `${id}[1m]`, 1_000_000])
  for (const id of ONE_M_ON_OPT_IN) {
    rows.push([id, false, id, 200_000], [id, true, `${id}[1m]`, 1_000_000])
  }
  for (const id of TWO_HUNDRED_K) for (const longContext of [false, true]) rows.push([id, longContext, id, 200_000])
  for (const [id, longContext, cli, window] of rows) {
    assert.equal(cliModelId(id, longContext), cli, `${id} longContext=${longContext}: CLI id`)
    assert.equal(contextWindowFor(id, longContext), window, `${id} longContext=${longContext}: window`)
  }
})

test('a model the catalogue does not know keeps its bare id and 200K', () => {
  assert.equal(cliModelId('claude-unknown-9', true), 'claude-unknown-9')
  assert.equal(contextWindowFor('claude-unknown-9', true), 200_000)
})

test('every effort the CLI map accepts is advertised, so the harness lets it through', async () => {
  const { EFFORT, REASONING } = await import('../src/models.ts')
  assert.deepEqual(REASONING.efforts.map(effort => effort.id), Object.keys(EFFORT))
  assert.ok(REASONING.efforts.some(effort => effort.id === 'high'))
  assert.equal(REASONING.defaultEffort, undefined, 'a default would change callers that name no effort')
})
