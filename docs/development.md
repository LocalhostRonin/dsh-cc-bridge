# Development

You need Node 22.19 or later in the 22 line, or Node 24 and up (`engines` in `package.json`). Install dependencies with `npm ci`.

## Scripts

These are the scripts in `package.json`.

| Script | What it does |
|---|---|
| `npm run check` | Typechecks `src/` with `tsc --noEmit`. Fails on any error. |
| `npm run lint` | Runs ESLint with type-aware rules over `src/`, and lint rules over tests, scripts and the lint rules themselves. Fails on any warning. |
| `npm test` | Runs every `tests/*.test.mjs` with Node's built-in test runner. It is offline: no network, no Claude login. |
| `npm run build` | Emits `lib/` from `src/` with `tsc`. |
| `npm run prepack` | Runs lint, check, test and build, in that order. It runs before a pack or publish. |
| `npm run coverage` | Runs the suite under coverage. Fails if more of `src/` is uncovered than `coverage-floor.json` allows. |
| `npm run coverage:raise` | Lowers the uncovered counts in `coverage-floor.json` to what the suite just measured. |
| `npm run coverage:ratchet -- <rev>` | Fails if `coverage-floor.json` allows more uncovered code than it did at `<rev>`. |
| `npm run smoke:live` | The one opt-in live check. See [the live smoke](#the-live-smoke). |

`lib/` is committed because dsh loads the compiled plugin from it. CI runs `npm run build` and fails if that changes any tracked file, so after a change to `src/` run the build and commit `lib/` with it.

## What the gates check

- **Types.** `check` covers `src/` only. Tests import `src/*.ts` directly, using Node's built-in type stripping, so tests do not need a build.
- **Lint.** `src/` has no comments beyond the exported config docs listed in `lint/comment-allowlist.json`. What a comment would say is pinned in a test whose name states it, and `lint` fails any comment not on the list. Timers and deferrals (`setTimeout`, `setImmediate`, `queueMicrotask` and the like) are banned in `src/`, except the bounded wait in `withTimeout` in `src/session.ts`. An ordering race is fixed by fixing the order, not by waiting.
- **Coverage.** The floor holds how many lines, branches and functions no test reaches, overall and per file. Totals are not held, so deleting covered code is not a drop. The counts only fall: `coverage:raise` lowers them to what was measured, and `coverage:ratchet` rejects a commit whose floor allows more uncovered code than the revision it is held against. `src/config.ts` is type-only and listed as unmeasured; the ratchet refuses a new unmeasured file.
- **Docs.** `tests/readme.test.mjs` holds facts the docs state to the code: the long-context tiers and the model table against `src/models.ts`, the child environment variables against `src/adapter.ts`, the image limits against `src/images.ts`, the options against `src/config.ts`, the error codes and the reasons a call goes fresh against `src/`, the npm scripts against `package.json`, every session log line against `describePlan`, and every relative link and heading anchor.

CI (`.github/workflows/ci.yml`) runs lint, check, build, the `lib/` check and the tests on Node 22.19, 24 and 25 on Linux and on Node 25 on macOS. Coverage runs on Linux with Node 24.

## Test layout

All tests are in `tests/`, grouped by what they pin:

| Files | What they cover |
|---|---|
| `adapter.test.mjs` | The adapter end to end, with the CLI replaced by a fake. A real MCP client drives the tool server the adapter builds, through the same handler and tool-use id pairing the CLI uses. |
| `session.test.mjs`, `tools.test.mjs` | Parking, delivery and waiting, close order; the MCP tool server. |
| `continuity.test.mjs` | The session record: fingerprint, history comparison, plan and reason, how CLI messages are read. |
| `billing.test.mjs`, `failure.test.mjs` | The guard for usage credits (formerly Extra Usage), and how CLI error results become dsh error codes. |
| `models.test.mjs`, `images.test.mjs` | The model catalogue, windows and effort levels; image sizing, limits and rendering. |
| `interleavings.test.mjs` | Property tests over event orderings (see below). |
| `replay.test.mjs`, `sdk-wire.test.mjs`, `fakequery.test.mjs` | Recorded SDK streams replayed through the adapter, the SDK's wire fields held against the installed SDK, and the fake CLI held to the recorded wire. |
| `readme.test.mjs`, `lint.test.mjs`, `coverage-floor.test.mjs`, `live-smoke.test.mjs`, `index.test.mjs` | Docs against code, the lint rules, the coverage floor, the guard that keeps the live smoke opt-in, and the plugin entry point. |

`tests/support/` holds the fake CLI, a fake attachment service and the wire-contract helpers. `tests/fixtures/sdk-stream/` holds the recorded streams.

### Interleavings

The interleavings test draws a list of steps from a weighted set (the CLI's stream, the harness's calls and aborts, teardown), applies them to the real adapter with a scripted child, and checks invariants that must hold however the steps interleave. It runs 5000 runs on a fixed seed by default. A failure prints the shrunk step list.

```sh
# the property alone
node --experimental-test-module-mocks --test tests/interleavings.test.mjs

# a longer local run; FC_SEED picks another seed
FC_RUNS=60000 node --experimental-test-module-mocks --test tests/interleavings.test.mjs

# replay the seed and run count a failure printed
FC_SEED=<seed> FC_RUNS=<runs> node --experimental-test-module-mocks --test tests/interleavings.test.mjs
```

### Recorded fixtures

The fixtures in `tests/fixtures/sdk-stream/` are real SDK and CLI output, sanitized. `scripts/record-sdk-stream.mjs` records them in a live run on your Claude login, and `scripts/sanitize-sdk-stream.mjs` removes anything that names the account or the machine, and refuses to write if it finds a leak. `replay.test.mjs` scans the committed fixtures with the same patterns. Recording costs real requests on your plan; do it only to refresh fixtures after an SDK upgrade.

## The live smoke

`npm run smoke:live` is the one check that runs the real adapter against the bundled CLI and your own Claude login. It is outside `npm test` and CI, and refuses to run unless `BRIDGE_LIVE_SMOKE=1` is set:

```sh
BRIDGE_LIVE_SMOKE=1 npm run smoke:live
```

What it costs: at most three `claude-haiku-5-5` requests on your plan, in a temporary working directory. It needs a working Claude Code login. A toolless turn comes first. Then a turn is offered an `echo` tool, calls it, is handed a random token back through the parked round, and must answer with that token.

It prints a PASS or FAIL table and exits 0 when every check passes, 1 on a failure, a billing stop or an error, and 2 when it refuses to run. The checks are: the installed SDK matches the pin, the toolless turn answers and ends with `stop`, no CLI child is left after it, the tool turn calls `echo` once, a child is alive while the round is parked, the answer carries the token, one query served the round, no child is left after `dispose()`, the CLI is the version the SDK bundles, every query ran on the plan login, and there was no billing stop.

The CLI keeps a session transcript for that temporary directory under your Claude config directory. The script prints the path and leaves the file.

## The session model

The session rules are model-checked with Quint. To run the model, see [specs/session-continuity](../specs/session-continuity/README.md). The model checks the design of the rules; the tests above check the code.

## Design records

Why the bridge is built the way it is: [decisions/](decisions/).
