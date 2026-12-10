# 2. Bill through the Agent SDK and the CLI, not the OAuth route

## Context

The harness can already sign in to Anthropic with a Claude Pro or Max account, through the OAuth flow that the `dsh-provider-login` package reaches. That works, but Pi, which uses the same underlying library, tells its users that third-party harness usage through that route draws from usage credits (formerly Extra Usage) and is billed per token, not against plan limits.

Driving the Claude Code CLI through Anthropic's Agent SDK is the route that lands usage on the plan. The Pi bridge by Eli Dickinson takes it.

Anthropic announced, and then unannounced, a change to how Agent SDK usage is billed. The ground is not settled.

## Decision

The bridge starts the Claude Code CLI bundled with the Agent SDK, once per query, and uses the login the user already made with `claude`. It does not authenticate, store credentials, or call Anthropic's API itself.

To keep usage on the plan:

- the child's environment has the variables that would move it onto another account removed (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`);
- the bridge stops before usage credits can pay unless `allowExtraUsage` is set, with a non-retryable `QUOTA` error. A retry could bill, so dsh must not retry it;
- the catalogue carries no per-model cost, because usage is billed to the plan.

## Consequences

- The Agent SDK is pinned to an exact version, because the bundled CLI is part of the contract.
- The billing risk stays open and is stated in the README. If Anthropic changes how this route is billed, the guard may need to change.
- The removed-variable list is a list of the variables known to matter, not a guarantee. The child inherits the rest of dsh's environment.
- The bridge never sees the credential. It cannot refresh or repair a login.
