# 1. Park the query across two `stream()` calls

## Context

The harness runs a tool round as two calls. `stream()` ends with a `tool-calls` finish, the harness runs the tools, and it calls `stream()` again with the results appended.

The Claude Code CLI runs the same round as one call that never ends. It invokes a tool and its query blocks inside that tool handler until the result comes back.

There are two ways to join them. The bridge can close the query when the first `stream()` returns and start a new one for the second call, stating the conversation again. Or it can keep the query alive between the two calls and hand the results to the handler that is waiting.

## Decision

Keep the query alive. When the first `stream()` ends with `tool-calls`, the query is parked, with the tool handler still awaiting. The second `stream()` delivers the results to the waiting handler and reads on from the same query.

This design comes from Shane Conner's original dsh-claude-bridge, which this project started from. The approach of driving the CLI through the Agent SDK follows the Pi bridge by Eli Dickinson.

This project added the rules that make it hold up under races:

- calls are paired to results by the tool-use id the CLI stamps on each request, not by order;
- delivery and waiting are decoupled, so a result that arrives before the CLI asks for it is kept until it does;
- a parked round waits for the calls the bridge announced to the harness, not the calls the child has dispatched.

## Consequences

- A tool round keeps its prompt cache, because it is one query to the CLI.
- A parked query holds a live child process. A cancelled call has to reap it, and a newer call on the same session has to close an older one without orphaning a child.
- Every ordering of "result arrives", "CLI asks", "call is cancelled" and "plugin unloads" is a possible race. This is where the project's defects have been, so the test suite has property tests over orderings (`tests/interleavings.test.mjs`).
- The design is described in [how it works](../how-it-works.md).
