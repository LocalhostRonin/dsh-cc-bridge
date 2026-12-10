export interface BridgeConfig {
    /** Also ask for the one-million-token window on the models where it is plan gated or paid by usage credits. */
    longContext?: boolean;
    /** A `claude` executable to run instead of the one the SDK ships. PATH is not consulted. */
    pathToClaudeCodeExecutable?: string;
    /** Working directory the CLI child runs in. Defaults to the harness process's. */
    cwd?: string;
    /** Let usage credits pay for requests. Off by default: one it would pay for stops with a non-retryable error naming the plan's reset. */
    allowExtraUsage?: boolean;
}
//# sourceMappingURL=config.d.ts.map