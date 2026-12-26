# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

## 0.3.3 - 2026-12-26

### Added

- dsh 0.3.0-rc.4 and 0.3.0-rc.5 passed the live compatibility test on Claude Haiku 5.5, and CI also runs lint, check, build and the tests against their dsh-llm. The bridge needed no change to run on them.

### Changed

- Failures from Claude's API now carry the codes dsh's own provider uses: `RATE_LIMIT` for HTTP 429, `SERVER` for a 5xx or an overload, and `INVALID_REQUEST` for HTTP 400. A 5xx and a 400 were `UNKNOWN`, and a temporary 429 was `QUOTA`. Usage and credit limits stay `QUOTA` and are not retried, and so does a usage tier's spend cap, which Anthropic reports as a 429. A spend limit you set yourself, which Anthropic reports as a 400, was `UNKNOWN` and is now `QUOTA`, as is a refusal whose error code says a spend limit is reached or credits are required. So is a refusal that says credits or a budget ran out in words the bridge did not know before, such as a Claude apps gateway's group budget or `Usage credits required for 1M context`, which 0.3.2 reported as `UNKNOWN`.
- dsh's default policy now runs a `RATE_LIMIT` or `SERVER` failure again, up to five times. Claude Code already retries such a request ten times by itself, so a failure that does not clear can take about 18 minutes and up to 66 requests before the turn fails, where it took about three minutes and 11. Set `CLAUDE_CODE_MAX_RETRIES` in dsh's environment to fail sooner.
- A request dsh runs again continues the same Claude Code session from its last clean reply, so your message is not in it twice and the tools are not run again.
- While usage credits are paying and the connection keeps dropping, the stop for paid requests can come late or not at all, because Claude Code reports who paid only at the end of a reply. A reply that breaks off is now run again, so paid requests can add up. `docs/configuration.md` gives the counts measured.

### Fixed

- A temporary 429 is no longer reported as an exhausted plan limit. Claude Code 2.1.354 marks one as a rejected limit that names no limit, and the bridge ended the turn with `QUOTA`, which dsh does not retry. When the report carried a reset time, the bridge also refused new requests until then.
- A reply whose stream breaks partway no longer ends the turn as a finished answer that holds only its first part. Claude Code asks for such a reply again by itself and reports success, but the bridge passed on only the first part, or nothing, or half of a tool call. The attempt now fails with `SERVER`, and dsh's default policy runs it again, so you get the whole reply or an error.
- A reply that Claude Code received without streaming, whole or in part, for example through a proxy that refuses to stream, no longer ends the turn as an empty or partial answer, or leaves it waiting when it called a tool. It fails with `SERVER` in the same way.

## 0.3.2 - 2026-12-22

### Added

- Claude Opus 5.6 and Claude Sonnet 5.6 in the model list. Both get the one-million-token window with no setting, the 2000 px image edge and all five effort levels, `medium` by default. On a subscription login with usage credits off, each level reached the API as named, the default was `medium`, and `[1m]` was served with a 1M window.

### Changed

- The bundled Agent SDK and Claude Code CLI moved to SDK 0.3.354 and CLI 2.1.354, the first build that knows the 5.6 models. A different build set with `pathToClaudeCodeExecutable` should be 2.1.354 or newer: 2.1.336 has no entry for either model.
- Effort levels and defaults were measured again on CLI 2.1.354. The twelve earlier models are unchanged.
- The recorded SDK streams the replay tests use were recorded again on CLI 2.1.354. They now include a replayed copy of the first user message and a `command_lifecycle` message, which the bridge ignores. The recording sanitizer now also replaces the usage-scope ids, the scope reset times and the wall-clock time a request was sent, and its leak scan fails on any epoch time that is not the fixture time.

### Fixed

- A reply that Claude Code cuts off at its output token limit now ends with `max-tokens`, not a normal stop. A tool round cut off this way is no longer held open waiting for results.
- A reply that did not finish now fails instead of ending with a normal stop on partial text. A stream that ends before Claude Code reports a result fails with `STREAM_CLOSED`. A result that does not show the reply finished, and a tool request on a call that offered no tools, fail with `UNKNOWN`.
- An incomplete result that arrives while a tool round is waiting is no longer skipped. The call that delivers the tool results now reports it.

## 0.3.1 - 2026-12-17

### Added

- Support for dsh 0.3.0-rc.2. dsh does not load a plugin whose dsh-llm peer range leaves out the running dsh, and the range ended at 0.2. It now also admits `^0.3.0-rc.2`, and dsh 0.2.1-rc.2 and later 0.2 releases still load the bridge.
- The live compatibility test runs dsh 0.3.0-rc.2 by default, and passed on dsh 0.2.1-rc.2, 0.2.2-rc.5, 0.2.3-alpha.4 and 0.3.0-rc.2. CI also runs lint, check, build and the tests against dsh-llm 0.3.0-rc.2.
- A test that fails when the package's dsh peer range would leave out a dsh version the live record shows passing.

## 0.3.0 - 2026-12-14

Changes since Shane Conner's original [dsh-claude-bridge](https://github.com/shaneconner/dsh-claude-bridge/tree/c9fa57c8eff5cbca03a890b050c8056da5d7a291), which this project started from.

### Added

- The Claude 5.5 models (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5) in the model list.
- Images. An image you attach, or a tool returns, now reaches Claude as an image instead of an omitted marker. Each image is fitted to the model's size limit through dsh's attachment service, with at most 100 images and 20 MiB of base64 per request.
- Session continuity. One dsh conversation now continues one Claude Code session, so a call sends only what is new instead of the whole conversation. A parked tool round gets its results delivered; a finished turn resumes the session. Anything that makes the history differ from what Claude Code has seen starts a fresh session.
- A log line for every session decision (`mode`, `reason`, `from`, `session`), with no message text in it.
- A guard against usage credits. A request that usage credits would pay for is stopped with a non-retryable `QUOTA` error that names the plan's reset time, and new requests are refused until then. The new `allowExtraUsage` option lets usage credits pay.
- Reasoning effort per model. Each model advertises the levels the CLI sends as named, and a level it does not offer is refused with `UNSUPPORTED_REASONING_EFFORT` before the CLI starts.
- Typed errors for CLI failures. A failed result from the CLI now ends the turn with a code (`AUTH`, `QUOTA`, `CONTEXT_WINDOW_EXCEEDED`, `UNKNOWN`) and the CLI's own detail, instead of a silent stop.
- `MALFORMED_RESPONSE` for a tool call with no usable id or name, and `INVALID_REQUEST` for a tool whose parameter schema is not an object. Both are codes dsh's own DeepSeek provider raises for the same situations. Neither is retried by default; dsh 0.2.2 and later can be set to retry `MALFORMED_RESPONSE`.
- An opt-in live smoke check, `npm run smoke:live`, that runs one real tool round on your Claude login.
- An opt-in live compatibility test, `npm run test:live-compat`. For each dsh version it installs dsh in a temporary sandbox and runs the bridge on your Claude login (Haiku 5.5, nine requests per version) through plain turns, tool rounds, parallel tool calls and a cancel. The result goes to `docs/live-compat.json`, and the README claims no more than that file shows. It passed on dsh 0.2.1-rc.2, 0.2.2-rc.5 and 0.2.3-alpha.4.
- Documentation: a short README, and `docs/` with how it works, configuration, troubleshooting, development and decision records.
- A formal model of the session rules in `specs/session-continuity`, written in Quint.
- Test coverage grew from two files to property tests over event orderings, replays of recorded SDK streams and a coverage floor that only rises. CI runs on Node 22.19, 24 and 25.
- A banner and a row of links at the top of the README, so each page is one click away.
- A page on whether using the bridge is allowed, `docs/is-this-allowed.md`, with a short version in the README.
- A troubleshooting section for when dsh does not load the plugin.

### Changed

- Docs and messages use Anthropic's current name for Extra Usage, usage credits. The `allowExtraUsage` option keeps its name.
- The prompt is rendered as tagged text (`<dsh_instructions>`, `<conversation>`, `<user>`, `<assistant>`, `<tool_call>`, `<tool_result>`) instead of `Human:` and `Assistant:` lines, so the model can tell dsh's instructions, your words and tool results apart. Tag-like text in a message is escaped.
- Every query now asks the CLI for summarized thinking, so reasoning streams on every model, not only when an effort level is sent.
- Each model gets a context window from measured behaviour. Models where the one-million-token window costs nothing extra now get it with no setting. `longContext` is now only for Opus 4.6 and Sonnet 4.6, and Haiku 4.5 stays at 200K.
- Effort levels are no longer renamed. The old list offered `minimal` and `xhigh` and sent them as `low` and `max`.
- The bundled Agent SDK and Claude Code CLI moved to SDK 0.3.336 and CLI 2.1.336.
- The CLI no longer sends a second request on each query only to name its session.
- Closing a query now also cancels input that was queued for it, so a queued message no longer runs as a turn of its own that nobody streams and your plan pays for.
- The package is renamed `dsh-cc-bridge`, and the credits name both authors.
- The package now declares which dsh versions it accepts: from 0.2.1-rc.1, 0.2.2-rc.1 or 0.2.3-alpha.1 up to, but not including, 0.3.0, with the matching `@deepseek-ai/cordis`. It used to accept any version, so dsh now skips it on a dsh outside that range.
- The README gives the npm command as the way to install.
- The README says which dsh versions the bridge was tested with, and a test fails if that line names a version `docs/live-compat.json` does not show as passing.
- The npm package now includes this changelog.
- The bridge type-checks against dsh-llm 0.2.2 and 0.2.3, where the error code must be one of dsh's own. Two types that said "any string" now name the codes they hold, and CI checks, lints, builds and tests against those two versions as well.
- The dependency floors for `@modelcontextprotocol/sdk` and `zod` were raised to clear audit advisories.

### Fixed

- A tool round now resumes the parked query. The harness delivers each result as its own `tool` message, which the original did not recognise, so every round started a new CLI query and a failed result lost its error flag.
- A new prompt after a stopped tool round no longer lands in the cancelled turn. It starts a fresh query.
- A cancelled call now reaps its parked round, and a call that was already aborted starts no query.
- Calls that offer no tools, or name a purpose such as compaction or a session title, no longer take the live session's key, so they can no longer end a parked round.
- The newest call on a session now wins. An older call ends with `STREAM_CLOSED` without orphaning its child, and a new call waits for the old child to end first.
- A tool round is no longer lost when a second call takes over the query part-way through it.
- A parked child that exits while it waits is now noticed, including after the CLI sent heartbeats or other messages. The next call starts a fresh query instead of finishing empty.
- A host abort now ends the call with the abort's reason, not a normal stop that looks like a finished turn.
- Tool results that hold only media, or mix text with media, are named in the prompt instead of rendering as "(no output)" or dropping the media.
- A tag opener split across two text blocks could reach the prompt unescaped. It is now escaped.
- Fable 5 now uses its 1M-token window, as the other models that get it with no setting do.
