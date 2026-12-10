# 3. dsh's instructions travel in the user turn

## Context

The harness sends system messages: its own instructions to the model. The CLI has a system prompt, either its `claude_code` preset or a replacement, and the SDK lets a caller append to it.

The obvious mapping is to pass the harness's system messages as the CLI's system prompt. The notes of the Pi bridge this project follows report that on a plan login the same harness text failed when sent in the system prompt, and passed when moved into a user message. The failure was a refusal or a charge to usage credits (formerly Extra Usage). The behaviour is reported there, not reproduced by a test in this repository.

## Decision

dsh's system messages are not sent as Claude's system prompt. They are wrapped in a `<dsh_instructions>` element at the head of the prompt, which reaches the CLI as the first user turn, ahead of the conversation. The CLI's system prompt stays the `claude_code` preset.

A call that sets the harness's separate `system` option has that text appended to the preset. That puts it in the system prompt, with the same risk. It is documented, and it is part of the session fingerprint.

## Consequences

- The model reads dsh's instructions as user text, not as system authority.
- The instructions are part of every fresh prompt and part of the session fingerprint. A change to them starts a fresh session.
- The decision rests on a reported behaviour. A change in the CLI or in Anthropic's handling could make it unnecessary or wrong, and there is no test that would notice. Revisit it if usage on a plan login changes.
