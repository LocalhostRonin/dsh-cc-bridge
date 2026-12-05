import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
export declare const SERVER_NAME = "harness-tools";
export type McpContentItem = {
    type: 'text';
    text: string;
} | {
    type: 'image';
    data: string;
    mimeType: string;
};
export interface McpResult {
    content: McpContentItem[];
    isError?: boolean;
}
export interface ToolServer {
    readonly config: {
        type: 'sdk';
        name: string;
        instance: McpServer;
    };
    readonly dshName: (sdkName: string) => string;
}
export declare function createToolServer(tools: readonly ToolSchema[], awaitResult: (toolUseId: string, name: string) => Promise<McpResult>): ToolServer;
//# sourceMappingURL=tools.d.ts.map