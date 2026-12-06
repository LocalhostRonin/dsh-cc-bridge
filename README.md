# dsh-cc-bridge

Use a Claude Pro or Max subscription as a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) model provider, by driving the Claude Code CLI through the Agent SDK.

Started from Shane Conner's [dsh-claude-bridge](https://github.com/shaneconner/dsh-claude-bridge/tree/c9fa57c8eff5cbca03a890b050c8056da5d7a291) (MIT).

## Install

```sh
dsh plugin --profile web add dsh-cc-bridge
```

Restart `dsh`. It registers one provider route, `claude-bridge`, and does not disable anything: it sits beside whatever else serves models and is chosen per agent by provider id.

You need to be signed in to Claude Code already. This bridge does not authenticate: it runs a CLI
that reads the credential `claude` login wrote, at `~/.claude/.credentials.json` (or
`$CLAUDE_CONFIG_DIR/.credentials.json`). Sign in with `claude` in a terminal, then `/login` there.

The CLI it runs is the one bundled with the Agent SDK, not whatever `claude` is on your PATH; PATH is
not consulted. Only the credential file is shared. Set `pathToClaudeCodeExecutable` to run a
different binary.

Settings are not read off disk. The child loads no user, project or local `settings.json`, so your own
hooks, plugins and skills stay out of it, and a stray `env` block cannot move the route off your plan.

## Why not just sign in to Anthropic

The harness can already do that, and it works. [`dsh-provider-login`](https://www.npmjs.com/package/dsh-provider-login) reaches the OAuth flow labelled "Anthropic (Claude Pro/Max)" that the harness registers.

The difference is billing, not capability. Per Pi's documentation of the same underlying library, third-party harness usage through that route **draws from extra usage and is billed per token, not against Claude plan limits**. Driving the CLI through the Agent SDK is the mechanism that lands usage on the plan instead.

That ground is not perfectly settled: Anthropic [announced and then unannounced](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) a change to how Agent SDK usage is billed. Know that before you depend on it.

This approach is not original. It is the same one [`pi-claude-bridge`](https://github.com/elidickinson/pi-claude-bridge) takes for the Pi agent, by Eli Dickinson, which is where the design here comes from.

## What works, and what does not

**Works.** Streaming text and reasoning; **tool calls**, including multi-round conversations; **images** in user messages and tool results; token usage with cache reads and writes; finish reasons; model listing and resolution; reasoning effort, below; and the one-million-token window, on by default where it was measured to need no Extra Usage, opt-in where it is plan gated or paid by Extra Usage, and never for Fable 5 and Haiku 4.5. The catalogue carries no per-model cost: usage is billed to the plan, so a dollar figure would be invented.

**Reasoning effort.** Each model offers Anthropic's own levels, `low`, `medium`, `high`, `xhigh` and `max`, as the Claude Code CLI sends them; the bridge renames none and maps none, so a level reaches Claude as the word you chose. Opus 4.6 and Sonnet 4.6 have no `xhigh`: the CLI sends `high` for it, so it is not offered. Haiku 4.5 has no level to choose: the CLI drops it. Every call asks the CLI for summarized thinking whether or not it names a level, so reasoning streams on every model, Haiku 4.5 included. There is no `minimal`. The harness marks the level the CLI uses when none is chosen: `medium` on Fable 5.2, Opus 5.5, Sonnet 5.5 and Haiku 5.5, `xhigh` on Opus 4.7, and `high` on the other models that have levels. A level a model does not offer is refused with `UNSUPPORTED_REASONING_EFFORT` before the CLI starts, instead of being sent as another level or left off, and so is any level on a model the bridge does not list. These levels and defaults were measured against Claude Code CLI 2.1.336 (Agent SDK 0.3.336), not copied from the docs, which differ on defaults; a later CLI that changes either needs them measured again.

Tools are the interesting part, because the two sides disagree about who blocks. The harness treats a tool round as two calls: `stream()` ends with a `tool-calls` finish, the harness runs the tools, and it calls `stream()` again with the results appended. The CLI treats the same round as one call that never ended: it invokes a tool and its query sits blocked inside that handler.

So the query is not closed when the first `stream()` returns. It is parked, with the handler still awaiting, and resumed when the results arrive. The harness's tools reach the CLI over an in-process MCP server, with their JSON Schemas served verbatim rather than round-tripped through Zod, which loses everything below the top level. Calls are paired to results by the tool-use id the CLI stamps on each request, because call order is not promised to match the order the blocks were emitted.

A result can also arrive before the CLI has got round to asking for it, so delivery and waiting are decoupled: whichever comes second finds the other. Assuming an order there deadlocks the pair.

What a parked round is waiting for is the set of calls the adapter reported to the harness, not the set the child has dispatched. Those differ on every parallel round, because the child dispatches its calls one at a time while the harness answers all of them in one message. Gating on the dispatched set drops the answers to the rest, and nothing carries them again.

**One DSH session, one Claude Code session.** For each harness session id the bridge keeps a record of what the Claude Code session has seen: the entries it was told, in the CLI's own order, and what its query is doing. The next call that offers tools extends that session when the host's history is the record plus entries the CLI can still take, and then only what is new is sent. Results for a parked round go to the live query (`deliver`); user entries after a finished turn resume the CLI's session (`resume`) and travel as one message, so the CLI's prefix cache sees the same conversation again. A clean result closes the query, so nothing idles between turns. Anything else starts a fresh query with the whole conversation stated inline, as every call did before, and the turn after continues from that: a compacted or edited history, a change of model, effort, tools, instructions or system text, an abort or a failed turn, a query that died, a call the CLI answered itself, and results that are not exactly the round's. A user entry the host adds after a round's results is written to the CLI's input and counts only once the CLI echoes it (`replay-user-messages`); one the CLI has not echoed by its next request or its result is not what the session saw, so the record is dropped and the next call is fresh. Each decision is one log line, `claude-bridge session: mode=… reason=… session=…`, which carries neither what was said nor the CLI's session id.

**Images.** An image the user attaches, or a tool returns, reaches Claude as an image, not as an `<omitted type="image"/>` marker. Every model the bridge lists is declared to take text and images, so the harness lets them through and its tools, attachments and subagents accept them. Each image is asked of dsh's attachment service as a version fitted to a long edge of 2000 px, or 1568 px on Opus 4.6, Sonnet 4.6 and Haiku 4.5, and to 3.75 MiB, which is inside what Anthropic accepts and what the bundled CLI leaves alone: it re-processes anything above 2000 px or about 3.75 MiB. The model reads dsh's own text naming the image beside it, and a tool's image comes back to a parked round as an MCP image after its text. A request carries at most 100 images and 20 MiB of base64; past that the call fails with `IMAGE_OFFLOAD_REQUIRED` and dsh offloads the oldest and tries again, and an image dsh has offloaded is told in words. Only images in user messages and tool results are sent: one in an assistant message is still named by its marker. A session sends an image once. A turn that continues it writes only the entries that are new, so the CLI's own history, which its prompt cache serves, carries the earlier images; a fresh query, in the cases above, sends every image still in the history again. Images in the history are read again on every call, from dsh's cache, because the history is compared with what the session saw by the image's bytes. This needs a harness that has the attachment service, which `@deepseek-ai/dsh-llm` 0.2.1-rc.2 does; an older one cannot load the plugin.

**Where DSH's instructions go.** The harness's system messages are not handed to Claude as its system prompt. They are wrapped in `<dsh_instructions>` at the head of the prompt, which reaches the CLI as the first user turn, ahead of the conversation. The instructions travel in the user turn because harness text placed in the system prompt, appended to the `claude_code` preset or replacing it, was refused or billed to Extra Usage on a plan login in testing, and moving the same text into a user message is what helped. A call that sets the harness's separate `system` option has that text appended to the preset, which puts it in the system prompt and carries that same risk.

**Cancelling.** The harness cancels by abandoning the stream, so that is where the child is ended: the abort reaches it directly rather than only through a control request it has to be well enough to answer, and an interrupt that is not acknowledged within five seconds stops being waited on. Otherwise a cancelled turn keeps running to completion, on your plan.

**Concurrency.** Sessions are held per harness session id, but a call that offers no tools, or names a purpose, never takes one or its record: with no MCP server it cannot park, so it runs detached and cannot evict a round parked under the same id. A second call that finds its key's query still running starts a query of its own and closes the first. The shipped session-title provider issues exactly that call, concurrently, under the live turn's own id.

## Configuration

```yaml
- id: claude-bridge
  name: 'dsh-cc-bridge'
  config:
    # Also ask for the 1M window on Opus 4.6 and Sonnet 4.6, where it is plan
    # gated or paid by Extra Usage. Opus 4.6 is free on Max but not on Pro;
    # Sonnet 4.6 needs Extra Usage. Fable 5.2, Opus 5.5, Opus 5 to 4.7, Sonnet 5
    # and 5.5 and Haiku 5.5 get 1M without this. Fable 5 and Haiku 4.5 stay at
    # 200K.
    longContext: false
    # Run a different claude binary. PATH is not consulted; left unset, the SDK
    # runs the one bundled in its own dependency.
    pathToClaudeCodeExecutable: /home/you/.local/bin/claude
    # Working directory for the CLI child. Defaults to the harness process's.
    cwd: /home/you/project
    # Let Extra Usage pay for requests. Off by default.
    allowExtraUsage: false
```

**Extra Usage.** Unless you set `allowExtraUsage: true`, a request that Extra Usage is paying for, or would pay for because the plan limit is reached, stops with a non-retryable error naming the plan's reset time, and new requests are refused until that time. A weekly limit that belongs to one model family (Opus, Sonnet or Fable) refuses only that family. Anthropic's own "out of extra usage" refusal ends a turn the same way. The refusal rests on the last state this adapter saw, so a reset earlier than reported, or Extra Usage changed by hand, is not noticed until the reported reset passes or the plugin reloads.

Some decisions are taken for you and are not options. The CLI child runs with `ENABLE_CLAUDEAI_MCP_SERVERS=0` and `DISABLE_AUTO_COMPACT=1`, its preset is told to exclude `CLAUDE.md` and `.claude/rules`, and it loads no settings files at all. Each hands a decision back to the harness that the CLI would otherwise make for itself: the harness owns tool discovery, compaction, and context files. The child also runs with `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`, which keeps it from sending a second request per query, on the turn's own model, only to title its session.

The variables that would move the child onto a different account, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK` and `CLAUDE_CODE_USE_VERTEX`, are removed from its environment rather than forwarded. The harness materializes `<cwd>/.env` and `$DSH_HOME/.env` into its own environment before any plugin loads, so one of these left in a `.env` for another tool would otherwise reach the child and bill per token.

## Development

```sh
npm run check              # typecheck
npm run lint               # type-aware lint
npm test                   # the gate suite
npm run build              # emit lib/
npm run coverage           # the suite under coverage; fails if more is uncovered than coverage-floor.json allows
npm run coverage:raise     # lower the uncovered counts in coverage-floor.json to what the suite measures
npm run coverage:ratchet -- <rev>   # fail if coverage-floor.json allows more uncovered than it did at <rev>
node --experimental-test-module-mocks --test tests/interleavings.test.mjs                  # the interleaving property alone: 5000 runs, fixed seed
FC_RUNS=60000 node --experimental-test-module-mocks --test tests/interleavings.test.mjs    # a long local run (about 90 s); FC_SEED picks another seed
FC_SEED=<seed> FC_RUNS=<runs> node --experimental-test-module-mocks --test tests/interleavings.test.mjs   # replay the seed and run count a failure printed
BRIDGE_LIVE_SMOKE=1 npm run smoke:live   # opt-in: one real tool round on your Claude login, up to three haiku requests
```

`npm run smoke:live` is the one check that runs the real adapter against the bundled CLI and your own Claude login. It is outside `npm test` and CI and refuses to run unless `BRIDGE_LIVE_SMOKE=1` is set. It makes up to three `claude-haiku-5-5` requests in a temporary working directory: a toolless turn, then a turn that is offered an `echo` tool, calls it, is handed a random token back through the parked round, and must answer with it. It prints a PASS/FAIL table (the SDK matches the pin, the CLI is the version the SDK bundles, one query for the tool round, no CLI child left, no billing stop) and exits 0 when all pass, 1 on a failure and 2 when it refuses. The CLI keeps its own session transcript for the temporary directory under your Claude config dir; the script prints the path and leaves it.

The suite covers the orderings the two sides can arrive in, which is where every real defect here has been. The adapter tests replace the CLI but not its tool calls: a genuine MCP client drives the server the adapter builds, through the same handler and the same tool-use id pairing the CLI uses.

Coverage of `src/` is held to a floor: `coverage-floor.json` records how many lines, branches and functions no test reaches, overall and per file. `npm run coverage` fails when any of those counts is above it, or when a source file that was measured is no longer loaded by a test. Totals are not held, so deleting covered code, or a change in how many branch ranges V8 reports, is no drop. The uncovered counts only fall: `coverage:raise` lowers the floor to what the suite measured, and `coverage:ratchet` fails a commit whose floor allows more uncovered than the one at the revision it is held against. `src/config.ts` is type-only, so it is listed as unmeasured; listing another file there is refused by the ratchet.

`src/` has no comments beyond the exported config docs, because comments go stale: what one would say is pinned in a test whose name states it, and `npm run lint` fails any comment not listed in `lint/comment-allowlist.json`.

## License

MIT
