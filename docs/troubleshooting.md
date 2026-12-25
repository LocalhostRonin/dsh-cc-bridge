# Troubleshooting

Start with the error code. The bridge raises every failure as a dsh error with a code, and the message says what happened. This page covers the failures the code and the tests show. Nothing here comes from a guess about the CLI.

| Code | Section |
|---|---|
| `AUTH` | [Not signed in](#not-signed-in) |
| `UNKNOWN` with HTTP 404 | [Model not available](#model-not-available) |
| `RATE_LIMIT`, `SERVER` | [Rate limits and overload](#rate-limits-and-overload) |
| `INVALID_REQUEST` with HTTP 400 | [Rejected requests](#rejected-requests) |
| `QUOTA` | [QUOTA](#quota) |
| `UNSUPPORTED_REASONING_EFFORT` | [UNSUPPORTED_REASONING_EFFORT](#unsupported_reasoning_effort) |
| `IMAGE_OFFLOAD_REQUIRED`, `UNSUPPORTED_CONTENT` | [Images](#images) |
| `CONTEXT_WINDOW_EXCEEDED` | [Context window](#context-window) |
| `STREAM_CLOSED` | [STREAM_CLOSED](#stream_closed) |
| `MALFORMED_RESPONSE`, `INVALID_REQUEST` with no status | [Tool errors](#tool-errors) |

## Not signed in

Code `AUTH`, message starting `Claude Code could not authenticate`.

The bridge does not sign in. It runs a CLI that reads the login `claude` wrote. The bridge reports `AUTH` when the CLI's result carries HTTP 401 or 403, or wording such as "Invalid API key", "Not logged in", "Authentication required", "Invalid auth token" or a request to run `/login`.

What to do:

1. In a terminal, run `claude` and sign in with your subscription, then retry.
2. If the message mentions your organization, the 403 comes from the organization: its administrator has to allow Claude subscription access for Claude Code.
3. Check that the environment dsh runs in does not set another account's credentials. The bridge removes five such variables, but not every one the CLI knows ([configuration](configuration.md#environment)).

## Model not available

Code `UNKNOWN`, status 404. The recorded example for a model id that does not exist reads:

```
Claude Code ended the query with an error (HTTP 404): There's an issue with the selected model (claude-no-such-model-9). It may not exist or you may not have access to it.
```

The bridge passes a model id it does not list straight to the CLI, so a typo, a retired id, or a model your plan cannot use all end this way. Check the id against the [model table](configuration.md#models), and check that your plan includes the model.

## Rate limits and overload

An HTTP 429 from Claude's API comes back as `RATE_LIMIT`, and a 5xx or "overloaded" failure as `SERVER`. The messages begin:

- `Claude's API rate limited the request (HTTP 429)`
- `Claude's API was overloaded or failing`, followed by the status when the CLI reported one
- `The stream of Claude's reply broke off before the reply was complete`, also `SERVER`

A plan limit is not one of these: it comes back as [`QUOTA`](#quota) and is not retried.

Two programs retry before you see the error:

1. Claude Code sends the request again itself. Measured with CLI 2.1.354 against a stand-in API: ten retries over about three minutes for a 500, a 529, or a 429 that names no plan limit.
2. dsh then runs the whole request again for `RATE_LIMIT` and `SERVER`. Its default policy does so up to five times, waiting from half a second up to ten seconds in between. Each time Claude Code starts its own retries over.

So a failure that does not clear can take about 18 minutes and up to 66 requests before the turn fails. Cancelling the turn stops it. To fail sooner, set `CLAUDE_CODE_MAX_RETRIES` to a smaller number in the environment dsh runs in; Claude Code reads it.

A reply that broke off is asked for again by both programs too. When part of the reply was streamed, Claude Code asks one more time in each of dsh's attempts, so a break that keeps coming back takes about 12 requests. It can ask up to its own retry limit instead when nothing was streamed yet, or when that one more request is refused as overloaded or gets no answer. When Claude Code gives up because the connection was lost, the turn ends with `UNKNOWN`, and dsh does not run it again.

If the turn ends with the message that the stream broke off, the last attempt was cut too: Claude's API may be overloaded, or a proxy, gateway or VPN may be closing long or quiet connections, or refusing to stream.

A request dsh runs again continues the same Claude Code session, and what you sent is not repeated in it. See [how it works](how-it-works.md#a-request-dsh-runs-again).

## Rejected requests

An HTTP 400 comes back as `INVALID_REQUEST`, with a message beginning `Claude's API rejected the request as invalid (HTTP 400)` and then the CLI's own text. dsh does not retry it; Claude Code may send it a few times within a second before giving up. A 400 whose text says the credit balance is too low or that a spend limit is reached, or whose error code says so, is [`QUOTA`](#quota) instead, and one that says the prompt is too long is [`CONTEXT_WINDOW_EXCEEDED`](#context-window).

## QUOTA

Code `QUOTA`. dsh's default policy does not retry it, and the bridge raises it on purpose, because a retry could bill usage credits (formerly Extra Usage). Several different situations give this code. The message text tells them apart.

| Message begins | Meaning |
|---|---|
| `Usage credits are paying for this request instead of your plan, so it was stopped` | The request was being paid by usage credits and `allowExtraUsage` is off. |
| `Your plan limit is reached and usage credits are on, so this request would bill usage credits` | The plan limit is hit and usage credits would pay. Stopped before anything was billed. |
| `Your plan limit is reached and usage credits are off or empty, so nothing was billed` | The plan limit is hit and nothing can pay. This stops even with `allowExtraUsage: true`. |
| `Claude refused the request with "You're out of extra usage" (HTTP 400)` | Anthropic's own refusal. It usually means the plan limit is reached and usage credits are off or empty; Anthropic's text still uses the old name, Extra Usage. It can also mean Anthropic treated the request as third-party use. |
| `Claude Code stopped on a usage or credit limit, and the request was not retried because a retry could bill` | Claude Code reported a usage or credit limit (HTTP 402, or wording such as "You've hit your weekly limit", "usage limit reached", "credit balance is too low", "requires usage credits", "Usage credits required for 1M context", "You have reached your API usage limits", "reached your specified workspace usage limits", "spend limit reached", "You've hit your team's shared budget", "Usage credits ran out", "Usage is paused", "usage credit cap is reached", "usage limit is set to $0" or a Claude apps gateway's "This request exceeds your group's budget"), or the API sent the error code `credits_required`, `spend_limit_reached` or one ending in `_spend_limit_reached`. A spend limit reported in one of these ways is `QUOTA` whether it arrives as a 429 or a 400. |

What to do depends on the cause:

- For the first two rows, wait for the reset the message names, or set `allowExtraUsage: true` if you accept usage credit charges.
- For the third row, wait for the reset. `allowExtraUsage` cannot help.
- The message names the plan's reset time in local time when the CLI reported one. Otherwise it says the time was not reported.
- When the reset time is known and in the future, the bridge also refuses new requests until then. That message says `No request was started and nothing was billed for this one.` A weekly limit that belongs to one model family refuses only that family. The hold is kept in memory; reloading the plugin clears it.
- The "out of extra usage" refusal and the Claude Code limit messages set no hold, because they carry no reset time. The next request goes through to the CLI again.

## UNSUPPORTED_REASONING_EFFORT

The message reads `provider "<provider>" model "<model>" does not support reasoning effort "<level>"`. The bridge raises it before the CLI starts.

Causes:

- The model has no such level. Opus 4.6 and Sonnet 4.6 have no `xhigh`.
- The model has no levels at all. Haiku 4.5 offers none.
- The model is one the bridge does not list. It offers no levels, so any level is refused.

Pick a level from the [model table](configuration.md#models), or leave the level unset and take the model's default.

## Images

**`IMAGE_OFFLOAD_REQUIRED`.** The request carries more than 100 images or more than 20 MiB of base64. The message reads `the request carries more images than 100 or 20971520 base64 bytes; N more of the oldest must be offloaded.` The error carries the number to offload, and dsh is expected to offload that many of the oldest images and call again. If you see it surfaced, that retry did not happen; remove or offload older images.

**`UNSUPPORTED_CONTENT`.** `an image needs the attachment service, and none is registered.` The harness the plugin is loaded into has no image attachment service. The bridge is built and typechecked against `@deepseek-ai/dsh-llm` 0.2.1-rc.2, the version its development dependency pins.

An image in an assistant message is never sent. It shows up as `<omitted type="image"/>`, not as an error.

## Context window

Code `CONTEXT_WINDOW_EXCEEDED`: `Claude Code reports the conversation does not fit the model's context window`. The CLI said the prompt is too long, or the model reached its limit. The default window is 200K; many models get 1M without a setting, and Opus 4.6 and Sonnet 4.6 need `longContext: true` ([models](configuration.md#models)). Compact the conversation or switch model.

## STREAM_CLOSED

`the CLI query was already closed`. A call ended because a newer call took over the same dsh session, or because the plugin unloaded while it waited. See [concurrency](how-it-works.md#concurrency).

`the CLI query ended before reporting a result`. The SDK stream ended before the bridge could confirm completion. Treat any text already streamed as partial.

## Tool errors

- `MALFORMED_RESPONSE`: Claude Code streamed a tool call with no usable id or name, so the call cannot be paired with a result.
- `INVALID_REQUEST`: dsh offered a tool whose parameter schema is not an object. MCP requires an object schema. The message names the tool.

Both are codes dsh defines, and dsh's own DeepSeek provider raises the same code for the same situation: `MALFORMED_RESPONSE` for a streamed tool call whose id or name is empty or not a string, `INVALID_REQUEST` for a request the service refuses with HTTP 400 or 413. The message is what tells you the bridge raised it. Neither is retried by default. dsh 0.2.2 and later list `MALFORMED_RESPONSE` among the codes its retry settings can retry; `INVALID_REQUEST` is not one of them.

## Other failures

Other CLI failures come back as `UNKNOWN`. For a CLI error result, the message includes the CLI's own text, shortened to 400 characters. This includes a CLI that stopped for its own reasons (for example `error_max_turns`), and an HTTP 413 for a request that is too large.

The bridge also returns `UNKNOWN` if a standalone request tries to call a tool when none were offered, or if the SDK result does not establish completion. If the result says the model reached its output token limit, the bridge reports `max-tokens` to dsh rather than a normal stop.

## The plugin does not load

If `claude-bridge` does not appear in dsh, check which dsh you run. dsh skips a plugin whose declared dsh range does not include the running dsh version, and the bridge declares its range in the `peerDependencies` of its package. The [README](../README.md#install) lists the versions it was tested with.

What to do: update the bridge with `dsh plugin --profile web add dsh-cc-bridge`. If your dsh is newer than the latest release accepts, no release covers it yet; [open an issue](https://github.com/LocalhostRonin/dsh-cc-bridge/issues).

## Reading the session log line

Every call that offers tools logs one line at info level. It tells you whether the call continued the Claude Code session or started over:

```
claude-bridge session: mode=fresh reason=fingerprint:tools session=a1b2c3d4
```

- `mode=fresh` is correct on the first call and after anything that changes the conversation. It costs more, because the whole conversation is sent again. Frequent `fresh` calls are worth a look at the reason.
- `reason=fingerprint:<fields>` means a setting changed between calls (model, effort, `cwd`, instructions, `system` text or the tool list). If the tool list changes from call to call, every call is fresh.
- `reason=chain-mismatch:<n>` means the history stopped matching at entry `n`: an edit, a compaction or a branch.
- `reason=running` means two calls overlapped on one session.

The full list of reasons is in [how it works](how-it-works.md#why-a-call-goes-fresh). Calls that offer no tools, and calls that name a purpose (such as a title request), log nothing.

## Checking a clone end to end

From a clone, you can run one real tool round against your own login. It makes up to three `claude-haiku-5-5` requests on your plan, so it is opt-in:

```sh
BRIDGE_LIVE_SMOKE=1 npm run smoke:live
```

It prints a pass or fail table and exits 0 when all checks pass, 1 on a failure, and 2 when it refused to run. See [development](development.md#the-live-smoke).
