# 5. Close the query on a clean result

## Context

With a continuing session, the bridge could keep a finished turn's query open and push the next user message into it. The query would sit idle between turns, one live child process per dsh session, for as long as the session lasts. The bridge cannot tell when the user comes back.

The Claude Code session survives the process. The CLI writes it to disk, and a new query can resume it by session id.

## Decision

A clean result closes the query. A result is clean when its subtype is `success`, it is not an error, its terminal reason is `completed`, and the bridge reports a normal stop. The record stays and is marked idle. The next user message starts a new query that resumes the CLI session and carries only the new entries.

Any other end drops the record: token truncation, an abort, an error result, a dead child, an entry the CLI never took. A turn that parks on a tool round keeps its query, because the tool handler is waiting for the result.

If a resume finds no session on disk, the bridge starts a fresh query before any output reaches the caller, and logs `miss-fallback`.

## Consequences

- No child process idles between turns.
- Each new turn after a finished one pays the cost of starting a process and resuming from disk. The prompt cache serves the conversation, because it is the same session.
- The formal model lets a query stay open after a clean result and take a push. The code does not do that. The model covers the code's behaviour as the child exiting and a resume afterwards, so the invariants still apply.
- Nothing is sent to a resumed session unless it is all user entries. Anything else goes fresh.
