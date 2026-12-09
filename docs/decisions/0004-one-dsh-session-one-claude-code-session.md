# 4. One dsh session is one Claude Code session

## Context

Originally every call that started a query stated the whole conversation in its prompt. The model saw everything, but the CLI's prefix cache saw a new conversation each time. The result was correct and expensive.

The faithful fix is to continue one Claude Code session across dsh's calls, so that only new entries are sent. That is safe only if the bridge knows exactly what the session has seen. Several things can make a dsh history stop being an extension of that: compaction, an edited or rewritten older entry, a branch, a tool result the CLI never took because it answered the call itself, a user entry the CLI never absorbed, a changed model or tool list.

## Decision

For each dsh session id the bridge keeps a record in memory: a fingerprint of the settings that define a session (model, effort, working directory, instructions, `system` text, tools), the entries the session has seen as role and content digest, and what the query is doing.

On each call that offers tools, the record is compared with the history dsh sent. If the fingerprint is unchanged and the history is the record plus new entries the session can still take, the bridge sends only the new entries. It either delivers tool results to the parked query or resumes the Claude Code session. In every other case it starts a fresh query with the whole conversation.

An entry counts as seen only when the CLI is known to have taken it: a tool result when the CLI asks for it, a user entry when the CLI echoes it. If that does not happen, the record is dropped and the next call starts fresh. Images are compared by the digest of the bytes sent.

## Consequences

- Fresh is the safe answer. Any doubt falls back to it, so a wrong guess costs cache, not correctness.
- Each decision is logged with its mode and reason, so a surprising fresh start can be explained.
- The record is in memory. Restarting dsh or reloading the plugin makes the next call fresh.
- The rules are subtle enough that they were modelled before they were coded ([decision 7](0007-formal-model-before-session-code.md)). The model is in [specs/session-continuity](../../specs/session-continuity/README.md).
- Details: [how it works](../how-it-works.md#session-continuity).
