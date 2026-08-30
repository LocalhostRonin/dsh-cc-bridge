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
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
/** The server name, which also forms the prefix the CLI reports calls under. */
export declare const SERVER_NAME = "harness-tools";
/** What the CLI calls a tool of ours, versus what the harness calls it. */
export declare const sdkToolName: (name: string) => string;
/** One tool result on its way back to the CLI. */
export interface McpResult {
    content: {
        type: 'text';
        text: string;
    }[];
    isError?: boolean;
}
export interface ToolServer {
    readonly config: {
        type: 'sdk';
        name: string;
        instance: McpServer;
    };
    /** Harness tool name for a name the CLI reported. */
    readonly dshName: (sdkName: string) => string;
}
/**
 * Serve `tools` to the CLI, resolving each call through `awaitResult`.
 *
 * @param tools - the harness tools for this request.
 * @param awaitResult - resolves once the harness has run the call with that id.
 */
export declare function createToolServer(tools: readonly ToolSchema[], awaitResult: (toolUseId: string, name: string) => Promise<McpResult>): ToolServer;
//# sourceMappingURL=tools.d.ts.map