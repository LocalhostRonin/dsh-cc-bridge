/**
 * Deployment-owned options for the Claude bridge.
 *
 * @module dsh-claude-bridge/config
 */
export interface BridgeConfig {
    /**
     * Ask for the one-million-token window. Off by default: outside a Max plan it
     * draws extra usage, which is the exact thing this bridge exists to avoid, so
     * it is opted into rather than inherited from what a model supports.
     */
    longContext?: boolean;
    /** The `claude` executable, when it is not on PATH where the SDK looks. */
    pathToClaudeCodeExecutable?: string;
    /** Working directory the CLI child runs in. Defaults to the harness process's. */
    cwd?: string;
}
//# sourceMappingURL=config.d.ts.map