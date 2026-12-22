/**
 * The model catalogue and the ids the CLI is given for it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MODELS, offeredEffort, cliModelId, contextWindowFor, imageTierFor, inputModalitiesFor, reasoningFor } from '../src/models.ts'

test('the current Claude models are listed', () => {
  const ids = MODELS.map(entry => entry.id)
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
    assert.ok(ids.includes(id), `${id} is missing from MODELS`)
  }
})

/**
 * Measured in the Agent SDK against a subscription login, per plan: the rows other than claude-haiku-5-5 in
 * pi-claude-bridge diag/CONTEXT-SIZE.md, "Served context windows"; claude-haiku-5-5 by the live probe recorded
 * in this repo's commit 1e480ab, which has no row there. claude-fable-5 is the Pro, credits-on cells of that table
 * and one live request on a subscription login on 2026-12-10: `claude-fable-5[1m]` was served with contextWindow
 * 1000000. With Pro credits off the CLI refuses the model itself ("Fable 5 requires usage credits"), whatever the
 * id asked for, so there is no window for the bridge to pick differently. claude-opus-5-6 and claude-sonnet-5-6:
 * one `[1m]` request each on a subscription login with usage credits off, on 2026-12-22 (CLI 2.1.354), served with
 * contextWindow 1000000.
 *
 * `[1m]` serves 1M with Extra Usage off on every plan measured:
 */
const ONE_M_BY_DEFAULT = [
  'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5', 'claude-sonnet-5',
  'claude-opus-4-8', 'claude-opus-4-7', 'claude-fable-5',
]
/** `[1m]` is rejected on a plan or credit state, so it is asked for on opt-in only. */
const ONE_M_ON_OPT_IN = ['claude-opus-4-6', 'claude-sonnet-4-6']
/** Never asked for: `[1m]` is not served. */
const TWO_HUNDRED_K = ['claude-haiku-4-5']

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

test('catalogue entries carry an id, a name, a base window, a long-context mode, an image resolution and the effort levels, and no per-model cost: usage is billed to the plan', () => {
  for (const entry of MODELS) {
    const keys = Object.keys(entry).filter(key => key !== 'defaultEffort' && key !== 'efforts')
    assert.deepEqual(keys.sort(), ['contextWindow', 'id', 'longContext', 'name', 'resolution'], entry.id)
  }
})

test('a model the catalogue does not know keeps its bare id and 200K', () => {
  assert.equal(cliModelId('claude-unknown-9', true), 'claude-unknown-9')
  assert.equal(contextWindowFor('claude-unknown-9', true), 200_000)
})

/**
 * Measured on the wire of Claude Code CLI 2.1.354 (Agent SDK 0.3.354): every model asked for no level and each of
 * the five levels, and the `output_config.effort` of the request that reached the API read back, all HTTP 200.
 * `offered` are the levels the CLI sends as named; `none` is what it sends when no level is named. The CLI
 * sends `high` for `xhigh` on Opus 4.6 and Sonnet 4.6 and drops the effort for Haiku 4.5. A CLI whose
 * defaults or levels change needs this table measured again; the docs disagree with it on defaults only.
 * The twelve models that CLI 2.1.336 was measured on read the same on 2.1.354.
 */
const ALL_FIVE = ['low', 'medium', 'high', 'xhigh', 'max']
const WITHOUT_XHIGH = ['low', 'medium', 'high', 'max']
const MEASURED_ON_CLI_2_1_354 = {
  'claude-opus-5-6': { offered: ALL_FIVE, none: 'medium' },
  'claude-sonnet-5-6': { offered: ALL_FIVE, none: 'medium' },
  'claude-fable-5-2': { offered: ALL_FIVE, none: 'medium' },
  'claude-opus-5-5': { offered: ALL_FIVE, none: 'medium' },
  'claude-sonnet-5-5': { offered: ALL_FIVE, none: 'medium' },
  'claude-haiku-5-5': { offered: ALL_FIVE, none: 'medium' },
  'claude-opus-5': { offered: ALL_FIVE, none: 'high' },
  'claude-sonnet-5': { offered: ALL_FIVE, none: 'high' },
  'claude-fable-5': { offered: ALL_FIVE, none: 'high' },
  'claude-opus-4-8': { offered: ALL_FIVE, none: 'high' },
  'claude-opus-4-7': { offered: ALL_FIVE, none: 'xhigh' },
  'claude-opus-4-6': { offered: WITHOUT_XHIGH, none: 'high' },
  'claude-sonnet-4-6': { offered: WITHOUT_XHIGH, none: 'high' },
  'claude-haiku-4-5': { offered: [], none: undefined },
}

test('every catalogue model has exactly one measured effort row', () => {
  assert.deepEqual(Object.keys(MEASURED_ON_CLI_2_1_354).sort(), MODELS.map(entry => entry.id).sort())
})

test('each model advertises the levels the CLI sends as named, in Anthropic\'s words, with the default the CLI uses', () => {
  for (const [id, { offered, none }] of Object.entries(MEASURED_ON_CLI_2_1_354)) {
    const reasoning = reasoningFor(id)
    if (offered.length === 0) {
      assert.equal(reasoning, undefined, `${id}: the harness rejects an empty list, and the CLI sends no effort to choose`)
      continue
    }
    assert.deepEqual(reasoning.efforts.map(effort => effort.id), offered, `${id}: levels`)
    assert.deepEqual(reasoning.efforts.map(effort => effort.name), offered, `${id}: each level is shown as its own word`)
    assert.equal(reasoning.defaultEffort, none, `${id}: default`)
    assert.ok(offered.includes(none), `${id}: the default is one of the levels`)
  }
})

test('a model the catalogue does not know advertises no effort', () => {
  assert.equal(reasoningFor('claude-unknown-9'), undefined)
  assert.equal(offeredEffort('claude-unknown-9', 'high'), undefined)
})

test('the CLI is given the level as named when the model advertises it, and never another level for one it does not', () => {
  const asked = [...ALL_FIVE, 'minimal', 'turbo', '']
  for (const [id, { offered }] of Object.entries(MEASURED_ON_CLI_2_1_354)) {
    for (const level of asked) {
      assert.equal(offeredEffort(id, level), offered.includes(level) ? level : undefined, `${id} ${JSON.stringify(level)}`)
    }
  }
  assert.equal(offeredEffort('claude-opus-4-6', 'xhigh'), undefined, 'not sent as high or max')
  assert.equal(offeredEffort('claude-sonnet-4-6', 'xhigh'), undefined, 'not sent as high or max')
  assert.equal(offeredEffort('claude-opus-5-5', 'minimal'), undefined, 'not sent as low')
})

/**
 * Anthropic's vision doc: Claude 4.7 and later take 2,576 px (4,784 visual tokens) and every other model 1,568 px
 * (1,568 tokens). The bundled CLI 2.1.354, like 2.1.336, re-processes any image above 2,000 px, so the high tier asks for 2,000.
 */
const STANDARD_RESOLUTION = ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5']

test('the three models before Claude 4.7 take the standard image tier, every other model the high one', () => {
  for (const { id, resolution } of MODELS) {
    assert.equal(resolution, STANDARD_RESOLUTION.includes(id) ? 'standard' : 'high', id)
    assert.deepEqual(imageTierFor(id), resolution === 'high' ? { longEdge: 2000, visualTokens: 4784 } : { longEdge: 1568, visualTokens: 1568 }, id)
  }
})

test('a model the catalogue does not know gets the standard image tier and no declared input modalities', () => {
  assert.deepEqual(imageTierFor('claude-unknown-9'), { longEdge: 1568, visualTokens: 1568 })
  assert.equal(inputModalitiesFor('claude-unknown-9'), undefined)
})

test('every catalogue model declares text and image input, as every one of them reads images', () => {
  for (const { id } of MODELS) assert.deepEqual(inputModalitiesFor(id), ['text', 'image'], id)
})
