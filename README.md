<h1 align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg"><img src="assets/banner-light.svg" alt="dsh-cc-bridge" width="760"></picture></h1>

<p align="center"><strong>Use Claude models in DeepSeek Harness with your Claude Pro, Max or Ultra subscription, through Claude Code.</strong></p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="docs/is-this-allowed.md">Is this allowed?</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="docs/configuration.md">Configuration</a> ·
  <a href="docs/troubleshooting.md">Troubleshooting</a> ·
  <a href="docs/development.md">Development</a> ·
  <a href="docs/decisions/">Decisions</a> ·
  <a href="specs/">Specs</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

dsh-cc-bridge is a plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh). It adds one model provider, `claude-bridge`. To serve it, the plugin drives the Claude Code CLI through Anthropic's Agent SDK, so the work counts against your plan's quota.

## Is this allowed?

Yes, it works today. The bridge runs Claude Code through Anthropic's Agent SDK with your own Claude login, and it never handles credentials or calls the API itself. Anthropic says Agent SDK usage signed in with your plan draws from your subscription limits. It paused a previously announced change and may revisit it, so check [its page](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) for the latest. The project is not affiliated with or endorsed by Anthropic or DeepSeek. More: [docs/is-this-allowed.md](docs/is-this-allowed.md).

## Install

You need Node 22.19 or later in the 22 line, or Node 24 and up; dsh; and a Claude subscription.

1. **Sign in to Claude Code with your subscription.** Install Claude Code, run `claude` in a terminal and sign in (use `/login` there if it asks). The bridge does not authenticate; it needs that login to exist.
2. **Add the plugin.** Once the package is published to npm, the command is:
   ```sh
   dsh plugin --profile web add dsh-cc-bridge
   ```
   It is not published yet. Until it is, add it straight from GitHub:
   ```sh
   dsh plugin --profile web add github:LocalhostRonin/dsh-cc-bridge
   ```
3. **Restart dsh.** The plugin registers one route, `claude-bridge`, and disables nothing: it sits beside whatever else serves models.
4. **Pick a model per agent.** In dsh, an agent names a provider and a model. Use provider `claude-bridge` with a model id, for example `claude-bridge/claude-sonnet-5-5` or `claude-bridge/claude-opus-5-5`. The [model list](docs/configuration.md#models) has every id.

The CLI the bridge runs is the one bundled with the Agent SDK (Claude Code 2.1.336), not the `claude` on your `PATH`. Recorded test fixtures show it serving the 5.5 models. Set `pathToClaudeCodeExecutable` only if you want a different binary.

## What works

- Streaming text and reasoning.
- Tool calls, including several calls in one round and many rounds in one turn.
- Images in your messages and in tool results.
- Reasoning effort, from `low` to `max` on the models that have levels.
- The 1M-token window where it costs nothing extra; `longContext` opts in the two 4.6 models.
- Token usage with cache reads and writes.
- Cancelling: stopping a turn in dsh ends the Claude Code process.
- One dsh conversation maps to one Claude Code session, see below.

Claude Code's own tools are switched off. The only tools the model can call are the ones dsh offers, and dsh decides whether they run. Your own Claude Code settings, hooks and `CLAUDE.md` files are not loaded.

## Session continuity

A dsh conversation continues the same Claude Code session, so each call sends only what is new: your new messages, and messages dsh adds to the conversation itself, such as the ones from other agents. Anything that would make the history differ from what Claude Code has seen starts a fresh session by design: a change to instructions, model, effort or tools, an edit, a compaction, an abort.

Each decision is one log line:

```
claude-bridge session: mode=resume reason=prefix from=14 session=a1b2c3d4
```

- `mode` is `fresh`, `deliver` (tool results go to a waiting query) or `resume` (a finished session continues).
- `reason` says why. For `fresh` it names the check that failed; the list is in [how it works](docs/how-it-works.md#why-a-call-goes-fresh).
- `from` appears on `deliver` and `resume`: how many entries the session had already seen.
- `session` is the last eight characters of the dsh session id. The line carries no message text.

As an anecdote from one setup: over four and a half days of normal use on the author's machine, the share of Claude's input served from cache went from about 88% before this change to about 96% after it. Your numbers depend on how you work.

## Configuration

Options go in the plugin's `config:` block. There are four; all are optional.

```yaml
- id: claude-bridge
  name: 'dsh-cc-bridge'
  config:
    longContext: false
    allowExtraUsage: false
```

See [docs/configuration.md](docs/configuration.md) for every option, the model table, effort levels and what the child process runs with.

## Credits

- Started from Shane Conner's [dsh-claude-bridge](https://github.com/shaneconner/dsh-claude-bridge/tree/c9fa57c8eff5cbca03a890b050c8056da5d7a291) (MIT).
- Architecture reference: [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) by Eli Dickinson.
- Applies engineering principles from Lauren Tan's [pstack](https://github.com/cursor/plugins/tree/main/pstack): deterministic checks over written rules, a formal model before session code.

## License

MIT. See [LICENSE](LICENSE).
