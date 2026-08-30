/**
 * An in-process MCP server that serves the harness's tools to the CLI.
 *
 * The CLI's own built-in tools are switched off, so this is the only thing it
 * can call. Schemas go on the wire VERBATIM rather than through the Agent SDK's
 * `createSdkMcpServer`, which accepts only Zod and so forces a JSON Schema to
 * Zod and back round trip. That round trip is lossy below the top level. This
 * approach and that reasoning both come from `pi-claude-bridge`, which found it
 * the hard way.
 *
 * Handlers therefore go on the underlying protocol server instead of through
 * `registerTool`, which is the Zod-only path. Skipping it also skips its
 * argument validation, which is what we want: the harness validates and
 * executes its own tools, and a rejection here would only strand the call.
 *
 * @module dsh-claude-bridge/tools
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

/**
 * The CLI stamps every `tools/call` with the id of the `tool_use` block it came
 * from. That is the only reliable way to pair a call with its result: call order
 * is not promised to match the order the blocks were emitted, so counting calls
 * mispairs results the moment the two diverge.
 *
 * This is a Claude Code extension rather than part of the MCP spec. If it ever
 * stops arriving, every call fails loudly here instead of quietly pairing a
 * result to the wrong call, which is the trade this makes on purpose.
 */
const TOOL_USE_ID_META = 'claudecode/toolUseId'

/** The server name, which also forms the prefix the CLI reports calls under. */
export const SERVER_NAME = 'harness-tools'

/** What the CLI calls a tool of ours, versus what the harness calls it. */
export const sdkToolName = (name: string): string => `mcp__${SERVER_NAME}__${name}`

/** One tool result on its way back to the CLI. */
export interface McpResult {
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

export interface ToolServer {
  readonly config: { type: 'sdk'; name: string; instance: McpServer }
  /** Harness tool name for a name the CLI reported. */
  readonly dshName: (sdkName: string) => string
}

/**
 * Serve `tools` to the CLI, resolving each call through `awaitResult`.
 *
 * @param tools - the harness tools for this request.
 * @param awaitResult - resolves once the harness has run the call with that id.
 */
export function createToolServer(
  tools: readonly ToolSchema[],
  awaitResult: (toolUseId: string, name: string) => Promise<McpResult>,
): ToolServer {
  const server = new McpServer({ name: SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
  const byName = new Map(tools.map(tool => [tool.name, tool]))

  for (const tool of tools) {
    const schema = tool.parameters as Record<string, unknown> | undefined
    // MCP requires an object schema. Naming the offending tool at startup beats
    // degrading it to "takes no arguments", which surfaces much later as the
    // model calling it empty and the harness rejecting its own request.
    if (schema === undefined || schema['type'] !== 'object') {
      throw new LlmError(
        `tool "${tool.name}" has a ${String(schema?.['type'] ?? 'missing')} parameter schema; MCP requires an object schema.`,
        'INVALID_TOOL_SCHEMA')
    }
  }

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as { type: 'object' },
    })),
  }))

  server.server.setRequestHandler(CallToolRequestSchema, async request => {
    const tool = byName.get(request.params.name)
    if (tool === undefined) throw new Error(`unknown tool: ${request.params.name}`)
    const toolUseId = request.params._meta?.[TOOL_USE_ID_META]
    if (typeof toolUseId !== 'string') {
      throw new Error(
        `${tool.name}: tools/call carried no _meta["${TOOL_USE_ID_META}"], so its result cannot be paired with its call.`)
    }
    const { content, isError } = await awaitResult(toolUseId, tool.name)
    return { content, isError }
  })

  const prefix = `mcp__${SERVER_NAME}__`
  return {
    config: { type: 'sdk', name: SERVER_NAME, instance: server },
    dshName: sdkName => (sdkName.startsWith(prefix) ? sdkName.slice(prefix.length) : sdkName),
  }
}
