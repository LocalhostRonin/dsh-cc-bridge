# Is this allowed?

Yes, it works today, and the rules may change. This page says what the bridge does, what Anthropic has said about it, and how it is billed. Anthropic's own page is the source of truth.

## What the bridge does

The bridge starts the real Claude Code CLI that comes bundled with Anthropic's Agent SDK. That CLI uses the login you made with `claude`. The bridge stores no credentials and makes no API calls itself. It is not affiliated with or endorsed by Anthropic or DeepSeek.

## What Anthropic says

Anthropic's support page on [using the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) was last updated on 2026-10-30. It carries two updates:

- 2026-06-15: "We've paused the previously-announced changes to Claude Agent SDK usage. For now, nothing has changed: Claude Agent SDK, `claude -p`, and third-party app usage still draw from your subscription limits."
- 2026-10-07: Max, Ultra and Team plans include monthly API credits that apply when you use an API key from a linked Console organization. Signed in with the plan, Agent SDK usage still draws from subscription limits.

"For now" can change. Anthropic paused the earlier change and may revisit it, so check [that page](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) for the latest before you depend on this.

## Billing

dsh can also sign in to Anthropic directly, through the OAuth route that the [`dsh-provider-login`](https://www.npmjs.com/package/dsh-provider-login) package reaches. Pi, which uses the same underlying library, reports that third-party harness usage through that route is billed to Extra Usage per token. This bridge takes the Agent SDK route instead, so usage lands on your plan quota.

When your plan limit runs out, the bridge stops the request instead of letting Extra Usage pay, unless you set `allowExtraUsage: true`. Even with that set, a request stops when the plan limit is reached and Extra Usage is off or empty, because there is nothing to pay with, and nothing is billed. See [Extra Usage](configuration.md#extra-usage) and [troubleshooting](troubleshooting.md#quota).
