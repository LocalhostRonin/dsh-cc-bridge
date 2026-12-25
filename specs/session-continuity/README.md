# Session continuity model

A formal model of one rule: **one dsh session is one Claude Code session, until dsh's history stops being an extension of what Claude Code has seen.** The bridge's code follows this rule; the model was written and checked before that code. The code is described in [how it works](../../docs/how-it-works.md#session-continuity) and the choice is recorded in [decision 0007](../../docs/decisions/0007-formal-model-before-session-code.md).

The model is written in [Quint](https://quint-lang.org). The files are:

- `session.qnt`: the model and its invariants.
- `session_test.qnt`: fixed traces. Each one replays a known failure, or a case the rule must handle, against one design and states what must be true at the end.

## What the model describes

The model has one dsh session and one Claude Code session behind it. dsh keeps a history of entries (user messages, assistant replies, tool results, and entries dsh adds itself, such as a time sample or a message from another agent). Entries are abstract: a kind, a number and a version.

Each time dsh asks the bridge for a reply, the bridge either sends only the new entries into the existing Claude Code session, or starts a fresh session from the whole history. "Sending into" the session has four forms: delivering tool results to a parked query, pushing new user entries into a live query, resuming a stored Claude Code session, or resuming it at its last clean reply after a failure the host runs again.

The model lets the world misbehave. Steps include:

- a parallel tool round, with results arriving in a different order;
- Claude Code answering a tool call itself, so dsh's result is never used;
- compaction, an older entry rewritten, or the history branching;
- the host aborting a call, a second call taking over the same session, the child process exiting, or dsh restarting;
- user entries queued while a round is in flight, echoed back at different times, or never;
- a request failing in a way the host runs again, such as a rate limit, with or without part of a reply already written;
- side requests (such as a title request) that must not touch the record.

## What the model checks

These invariants must hold in every reachable state. `ALL` is the conjunction of all six.

| Invariant | In one line |
|---|---|
| `SEEN_MATCHES` | Whenever the bridge sends into an existing session, what the session has seen plus what is sent equals dsh's history. |
| `NO_LOST_RESULT` | A tool result the host ran is either seen by the session, or the next call starts fresh. |
| `RECORD_EXACT` | The bridge's record of what the session has seen equals what it has really seen, unless the record was already marked as untrusted. |
| `NO_SEND_AFTER_OUTPUT_ON_FALLBACK` | After output has been streamed for a call, the bridge never starts over with a fresh query for the same call. |
| `ONE_HOLDER` | At most one live Claude Code process holds a given dsh session. |
| `NO_STRAY_TURN` | The bridge never sends into a session that holds input it has not absorbed, or that ran a turn nobody asked for. |

The model also has witnesses (`wInjectedMidTurnSameSession`, `wPush`, `wDeliver` and others). A witness is a state the run should reach at least once. It guards against a model so strict that it never lets the interesting case happen.

## Designs in the file

`DESIGN` selects which bridge behaviour is modelled. Each design has a module name.

| Module | Design |
|---|---|
| `old1`, `old2`, `old3` | Three earlier designs, each keeping a "pointer" to what the session had seen in a different way. |
| `new4` | The current rule: an exact record of what the session has seen. |
| `mut5` to `mut8` | The current rule with one safeguard removed each: no check that a result was taken, no prefix check on delivery, a fresh restart after output, a user entry recorded when written instead of when echoed. |
| `new9` | The current rule: `new4`, plus taking a session back to its last clean reply when the host runs a failed request again. |
| `mut10`, `mut11`, `mut12` | `new9` with one safeguard removed each: the session is resumed whole, with the failed request still in it; the failed request's entries stay in the bridge's record; or only the user's own entries are restated after a rewind. |

The mutants show that the invariants can fail. Each one violates at least one invariant, so a pass on `new4` or `new9` means something.

## What it found against the old designs

Three kinds of break showed up against the earlier designs. Each is a fixed trace in `session_test.qnt` (names start with `b1_`, `b2_` or `b3_`). Against the old modules the trace ends in a violated invariant, with one exception: the last old design already closed the third break across turns, though not within a turn. Against `new4_test` it satisfies every invariant, and the bridge starts a fresh session where the old designs sent into a stale one.

1. **History changed between rounds.** The history was compacted, or an older entry rewritten, while a round was parked. The old designs still believed the session matched, and sent only the tail.
2. **The stored reply differs from the streamed one.** The assistant entry dsh keeps is not byte-for-byte what Claude Code produced. The old pointer said they matched, and the next call resumed a session whose history was different.
3. **Claude Code answered a call itself.** The host's result for that call was handed over but never used. The old designs counted it as seen.

Three review rounds each found a break of the same rule. That is why the rule was modelled and replaced, instead of patched a fourth time.

## A request the host runs again

dsh runs a request again, with the same history, after a rate limit or a server failure. By then the Claude Code session holds that request's input, perhaps part of a reply, and an error entry. Resuming the session as it is would give Claude the input twice.

The model keeps two marks at each clean reply: how much of the transcript the session held, and the record the bridge had. A rewind goes back to both, then restates every entry the history holds after them, replies and tool results included. `--resume-session-at` is what does this in the CLI. With no clean reply yet there is nothing to go back to, so the next call starts fresh.

`retryStep` is a narrower step for these designs: it leaves out most of the other misbehaviour, so that far more random traces reach a rewind, and reach one after a tool round.

## How to run

Install Quint 0.35.0 (`npm install -g @informalsystems/quint@0.35.0`) or call it through `npx -y @informalsystems/quint@0.35.0`. From this directory:

```sh
# both files typecheck
quint typecheck session.qnt
quint typecheck session_test.qnt

# fixed traces; the pattern skips helper runs that carry no assertion
quint test session_test.qnt --main=new4_test --match '^[a-z0-9]+_'
quint test session_test.qnt --main=old1_test --match '^[a-z0-9]+_'
quint test session_test.qnt --main=new9_test --match '^[a-z0-9]+_'

# random simulation of the current rule: expect "No violation found"
quint run session.qnt --main=new4 --invariant=ALL --max-samples=20000 --max-steps=30 --seed=1
quint run session.qnt --main=new9 --invariant=ALL --max-samples=100000 --max-steps=30 --seed=1
quint run session.qnt --main=new9 --step=retryStep --invariant=ALL --witnesses wRewind wRewindTools --max-samples=100000 --max-steps=30 --seed=1

# the same run against an old design or a mutant finds a violation
quint run session.qnt --main=old1 --invariant=RECORD_EXACT --max-samples=20000 --max-steps=30 --seed=1
quint run session.qnt --main=mut8 --invariant=NO_STRAY_TURN --max-samples=20000 --max-steps=30 --seed=1
quint run session.qnt --main=mut10 --invariant=SEEN_MATCHES --max-samples=20000 --max-steps=30 --seed=1
quint run session.qnt --main=mut11 --step=retryStep --invariant=ALL --max-samples=20000 --max-steps=30 --seed=1
quint run session.qnt --main=mut12 --step=retryStep --invariant=ALL --max-samples=20000 --max-steps=30 --seed=1

# check that a witness is reachable
quint run session.qnt --main=new4 --invariant=ALL --witnesses wInjectedMidTurnSameSession --max-samples=300000 --max-steps=30 --seed=1
```

Test modules are `old1_test`, `old2_test`, `old3_test`, `new4_test`, `mut8_test`, `new9_test`, `mut10_test`, `mut11_test` and `mut12_test`. A `quint run` explores random traces; it samples the state space and does not prove the invariants for every trace. More samples reach rarer cases.

## What this does not cover

The model checks the design of the session rules, not every line of code. The tests check the code: `tests/continuity.test.mjs` pins the decision rule, `tests/adapter.test.mjs` and `tests/interleavings.test.mjs` drive the real adapter.

The model leaves out several things the code does:

- Entries are abstract. It does not model the text or images in an entry.
- It models one dsh session and one call in flight. A second call is a supersede: cut the first, then begin.
- It does not model which failures the host runs again, or how often. A failure it does not run again, and a failure that arrives after the host aborted, is the abort step: the record is dropped.
- Any change to the instructions, model, effort, working directory, system text or tools goes fresh. The model does not break that down by field.
- It lets a query stay open after a clean result and take a push. The code closes the query after a clean result and resumes the Claude Code session on the next turn ([decision 0005](../../docs/decisions/0005-close-the-query-on-a-clean-result.md)). The model covers that case as the child process exiting and a resume afterwards (`resume_after_exit`).
- It lets Claude Code absorb a queued entry at any time after the call ended. This is wider than real behaviour, so it stays on the safe side.
