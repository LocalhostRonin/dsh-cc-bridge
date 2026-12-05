
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

const TOOL_USE_ID_META = 'claudecode/toolUseId'

export const SERVER_NAME = 'harness-tools'

export type McpContentItem = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

export interface McpResult {
  content: McpContentItem[]
  isError?: boolean
}

export interface ToolServer {
  readonly config: { type: 'sdk'; name: string; instance: McpServer }
  readonly dshName: (sdkName: string) => string
}

export function createToolServer(
  tools: readonly ToolSchema[],
  awaitResult: (toolUseId: string, name: string) => Promise<McpResult>,
): ToolServer {
  const server = new McpServer({ name: SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } })
  const byName = new Map(tools.map(tool => [tool.name, tool]))

  for (const tool of tools) {
    const schema = tool.parameters as Record<string, unknown> | undefined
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
