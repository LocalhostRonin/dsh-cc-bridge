/**
 * The in-process MCP server that serves the harness's tools to the CLI,
 * driven by a genuine MCP client over a linked in-memory pair.
 */

import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { createToolServer } from '../src/tools.ts'

const TEST_TIMEOUT_MS = 3000
const test = (name, body) => nodeTest(name, { timeout: TEST_TIMEOUT_MS }, body)

const NESTED_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'where to write', minLength: 1 },
    mode: { enum: ['append', 'replace'], default: 'replace' },
    edits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          find: { type: 'string' },
          replace: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        },
        required: ['find'],
        additionalProperties: false,
      },
    },
  },
  required: ['path'],
  additionalProperties: false,
}

const connect = async (tools, awaitResult = () => Promise.reject(new Error('no result expected'))) => {
  const { config } = createToolServer(tools, awaitResult)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await config.instance.server.connect(serverSide)
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} })
  await client.connect(clientSide)
  return client
}

test('a tool\'s parameter schema is served verbatim below the top level', async () => {
  const client = await connect([{ name: 'edit', description: 'edit a file', parameters: NESTED_SCHEMA }])
  const { tools } = await client.listTools()
  assert.equal(tools.length, 1)
  assert.equal(tools[0].name, 'edit')
  assert.equal(tools[0].description, 'edit a file')
  assert.deepEqual(tools[0].inputSchema, NESTED_SCHEMA)
})

test('a parameter schema that is not an object is refused at startup, naming the tool', () => {
  for (const [parameters, kind] of [[{ type: 'string' }, 'string'], [undefined, 'missing'], [{ properties: {} }, 'missing']]) {
    assert.throws(
      () => createToolServer([{ name: 'broken_tool', description: 'x', parameters }], () => Promise.reject(new Error('unused'))),
      error => {
        assert.ok(error instanceof LlmError, `${error}`)
        assert.equal(error.code, 'INVALID_TOOL_SCHEMA')
        assert.match(error.message, /"broken_tool"/)
        assert.match(error.message, new RegExp(`has a ${kind} parameter schema`))
        return true
      },
    )
  }
})

test('a tools/call carrying the tool_use id is answered by the result awaited under that id', async () => {
  const asked = []
  const client = await connect([{ name: 'alpha', description: 'a', parameters: NESTED_SCHEMA }], (toolUseId, name) => {
    asked.push([toolUseId, name])
    return Promise.resolve({ content: [{ type: 'text', text: 'done' }], isError: true })
  })
  const result = await client.callTool({ name: 'alpha', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_A' } })
  assert.deepEqual(asked, [['toolu_A', 'alpha']])
  assert.deepEqual(result.content, [{ type: 'text', text: 'done' }])
  assert.equal(result.isError, true)
})

test('an image in a result reaches the CLI as an MCP image beside its text, in order', async () => {
  const content = [
    { type: 'text', text: 'screenshot' },
    { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    { type: 'text', text: 'after' },
  ]
  const client = await connect([{ name: 'alpha', description: 'a', parameters: NESTED_SCHEMA }], () => Promise.resolve({ content }))
  const result = await client.callTool({ name: 'alpha', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_A' } })
  assert.deepEqual(result.content, content)
})

test('a tools/call without _meta["claudecode/toolUseId"] fails loudly instead of pairing by call order', async () => {
  let awaited = 0
  const client = await connect([{ name: 'alpha', description: 'a', parameters: NESTED_SCHEMA }], () => {
    awaited += 1
    return Promise.resolve({ content: [{ type: 'text', text: 'wrong pairing' }] })
  })
  await assert.rejects(
    client.callTool({ name: 'alpha', arguments: {} }),
    error => {
      assert.match(error.message, /alpha/)
      assert.match(error.message, /claudecode\/toolUseId/)
      return true
    },
  )
  assert.equal(awaited, 0, 'a result was awaited for a call that carries no id')
})

test('a tools/call for a tool the harness did not offer is refused by name, and no result is awaited', async () => {
  let awaited = 0
  const client = await connect([{ name: 'alpha', description: 'a', parameters: NESTED_SCHEMA }], () => {
    awaited += 1
    return Promise.resolve({ content: [{ type: 'text', text: 'wrong tool' }] })
  })
  await assert.rejects(
    client.callTool({ name: 'beta', arguments: {}, _meta: { 'claudecode/toolUseId': 'toolu_B' } }),
    error => {
      assert.match(error.message, /unknown tool: beta/)
      return true
    },
  )
  assert.equal(awaited, 0, 'a result was awaited for a tool that is not served')
})

test('the harness\'s tool name is the SDK name with its server prefix removed, and any other name is left alone', () => {
  const { dshName } = createToolServer([], () => Promise.reject(new Error('unused')))
  assert.equal(dshName('mcp__harness-tools__read_file'), 'read_file', 'the SDK name loses its server prefix')
  assert.equal(dshName('mcp__harness-tools__edit'), 'edit')
  assert.equal(dshName('read_file'), 'read_file', 'a name the CLI reports without the prefix passes through')
  assert.equal(dshName('mcp__other-server__edit'), 'mcp__other-server__edit', 'another server\'s tool is not renamed')
  assert.equal(dshName('prefix_mcp__harness-tools__edit'), 'prefix_mcp__harness-tools__edit', 'the prefix is only stripped at the start')
  assert.equal(dshName(''), '')
})
