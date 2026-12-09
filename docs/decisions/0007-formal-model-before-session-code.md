# 7. Model the session rules before writing the code

## Context

The session-continuity work went through review three times. Each review found a different break of the same rule: what the bridge believes its Claude Code session has seen must equal what the session has seen. The breaks were:

- the history changed between rounds (compaction, or an older entry rewritten) and the bridge still sent only the tail;
- the assistant entry dsh stores differs from what the CLI streamed, so the record was wrong;
- the CLI answered a tool call itself, so the result dsh ran was never used, and the record counted it.

Each was fixed on its own, and each fix left the next break possible. Three findings on one rule means the design is wrong, not the last patch.

## Decision

Model the rule formally before changing the code. The model is written in Quint. It holds the older designs and the new one side by side, states the invariants, and is checked against fixed traces and random simulation. The older designs must reproduce the three breaks. The new design must pass every invariant. Mutants of the new design, each with one safeguard removed, must each violate an invariant, to show the invariants can fail.

The code for session state is written to the model that passes. A change to how the bridge tracks what the CLI session has seen starts with the model.

## Consequences

- The model and its explanation live in [specs/session-continuity](../../specs/session-continuity/README.md).
- The model checks the design of the rules, not every line of code. The tests check the code.
- The model is an abstraction. It leaves out message text and images, models one session and one call in flight, and does not break the fingerprint down by field. A bug in those parts is not something it can find.
- Keeping the model and the code in step is work. It is worth it for the one part of the bridge where a wrong guess silently sends the model a different conversation than dsh believes it has.
