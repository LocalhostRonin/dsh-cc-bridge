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
    /**
     * A `claude` executable to run instead of the one the SDK ships.
     *
     * PATH is not consulted. Left unset, the SDK runs the binary bundled in its
     * own dependency, which is pinned to the SDK version and is usually behind a
     * separately installed CLI. Set this to run that one instead.
     */
    pathToClaudeCodeExecutable?: string;
    /** Working directory the CLI child runs in. Defaults to the harness process's. */
    cwd?: string;
}
//# sourceMappingURL=config.d.ts.map