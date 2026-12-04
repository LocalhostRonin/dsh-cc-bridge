/**
 * A DeepSeek Harness LLM adapter that answers through the Claude Code CLI.
 *
 * WHY THIS EXISTS AND WHY IT IS NOT pi-ai's `anthropic` ROUTE. The harness can
 * already sign in to Anthropic with a Pro or Max account, and that route works.
 * It bills per token from extra usage rather than against the plan. Driving the
 * CLI through the Agent SDK is the mechanism that draws on the plan instead, so
 * the difference between the two routes is money, not capability.
 *
 * @module dsh-claude-bridge/adapter
 */
import { query } from '@anthropic-ai/claude-agent-sdk';
import { LlmAdapter, LlmError, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm';
import { MODELS, EFFORT, REASONING, cliModelId, contextWindowFor } from "./models.js";
import { createToolServer } from "./tools.js";
import { BridgeSession, SessionStore } from "./session.js";
import { OUT_OF_EXTRA_USAGE_MESSAGE, classifyRateLimit, decide, isOutOfExtraUsage, resetOf, windowModelOf, } from "./billing.js";
import { errorResultOf } from "./failure.js";
/**
 * Environment the CLI child runs with.
 *
 * Both entries hand a decision back to the harness that the CLI would otherwise
 * make for itself: it must not discover its own connected MCP servers, and it
 * must not compact, because compaction here belongs to whatever the profile
 * mounted for it (dsh-fold, say) rather than to the model's own runtime.
 */
const CHILD_ENV = { ENABLE_CLAUDEAI_MCP_SERVERS: '0', DISABLE_AUTO_COMPACT: '1' };
/**
 * Variables that would send the child somewhere other than the signed-in
 * subscription, removed rather than merely left unset.
 *
 * The harness materializes `<cwd>/.env` and `$DSH_HOME/.env` into its own
 * environment before any plugin loads, and its bootstrap reject list does not
 * cover these names. So a key dropped in a `.env` for some other tool reaches
 * this process silently, and forwarding it would bill the API account per token
 * while the plan sits unused. The whole difference between the two routes is
 * money, so the route is pinned here rather than inherited.
 */
const AUTH_REDIRECTS = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
];
/**
 * The child's environment: this process's, minus anything that would redirect
 * authentication, plus the decisions the harness makes rather than the CLI.
 */
const childEnv = () => {
    const env = { ...process.env, ...CHILD_ENV };
    // Deleted, not set to undefined: an undefined value survives as the string
    // "undefined" through some spawn paths, which reads as a configured value.
    for (const name of AUTH_REDIRECTS)
        delete env[name];
    return env;
};
/** The CLI's preset would otherwise read the user's own instruction files. */
const CLAUDE_MD_EXCLUDES = ['**/CLAUDE.md', '**/.claude/rules/**'];
/** Text of a block set, ignoring blocks that carry no words. */
const textOf = (content) => content
    .filter((block) => block.type === 'text')
    .map(block => block.text)
    .join('\n');
/** Names of the elements the prompt is built from. */
const PROMPT_ELEMENTS = [
    'dsh_instructions', 'conversation', 'user', 'assistant', 'tool_call', 'tool_result', 'omitted', 'dsh_note',
];
/**
 * A `<` that opens or closes one of the prompt's own elements, in any case and
 * with whitespace around the slash or name. A longer name (`<users>`,
 * `<user_id>`) is somebody else's markup and does not match.
 */
const PROMPT_TAG_OPENER = new RegExp(`<(?=\\s*(?:/\\s*)?(?:${PROMPT_ELEMENTS.join('|')})(?![\\w-]))`, 'gi');
/**
 * Text written into the prompt. Only a `<` that would form one of the prompt's
 * own tags is changed, to `&lt;`, so no text can end its own element and pose as
 * the next turn or as instructions, while code, HTML and generics that the model
 * has to copy back byte for byte stay as written, unless they name one of the
 * prompt's own elements, as `Promise<User>` does.
 */
const inText = (text) => text.replace(PROMPT_TAG_OPENER, '&lt;');
const ATTRIBUTE_ESCAPES = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' };
/** A value written into a quoted attribute, which has no safe subset to leave alone. */
const inAttribute = (value) => value.replace(/[&"<>]/g, char => ATTRIBUTE_ESCAPES[char] ?? char);
/**
 * The model answers this prompt as one user message, so the closing note points
 * it at the user's latest request, since dsh's own context entries can follow
 * that request, and stops it from imitating the tool entries, which record tools
 * already run and are not a way to run one.
 */
const PROMPT_NOTE = [
    '<dsh_note>',
    'Respond as the assistant to the user\'s latest request; entries that only add context, such as the time or '
        + 'runtime details, are not requests. tool_call and tool_result entries record tools already run; '
        + 'to use a tool, call it through the tool interface instead of writing them.',
    '</dsh_note>',
].join('\n');
/**
 * Render the conversation as one prompt: the harness's instructions, then every
 * turn as its own element, so the model can tell its instructions, the user's
 * words, its own past turns, and the tool calls and results apart. The latest
 * entry is always the last one inside `<conversation>`.
 *
 * Text carries no indentation. The only change to what the user or a tool wrote
 * is the `&lt;` that `inText` puts in place of a `<` that would form a tag.
 * The prompt is a pure function of the messages: no timestamps, no generated ids.
 *
 * A NAMED LIMITATION, not an oversight. The CLI owns its own session history
 * and the faithful way to carry a conversation into it is to write its session
 * file and resume, which is what the Pi bridge does. This build states the turns
 * inline instead, so the model sees the whole conversation but the CLI's prefix
 * cache sees a new one each turn. That is correct and expensive, in that order.
 */
const promptFrom = (messages) => {
    const instructions = [];
    const entries = [];
    for (const message of messages) {
        // A developer message records tool additions and removals for the harness's
        // own bookkeeping. It is not something either party said.
        if (message.role === 'developer')
            continue;
        if (message.role === 'system') {
            const text = textOf(message.content);
            if (text)
                instructions.push(text);
            continue;
        }
        if (message.role === 'tool') {
            const status = message.isError === true ? 'error' : 'ok';
            const output = inText(textOf(message.content) || '(no output)');
            entries.push(`<tool_result id="${inAttribute(String(message.toolCallId))}" status="${status}">\n${output}\n</tool_result>`);
            continue;
        }
        const lines = [];
        for (const block of message.content) {
            if (block.type === 'text') {
                lines.push(inText(block.text));
                continue;
            }
            // A tool call and its result are the record of what the model already
            // learned. Keeping only text blocks dropped both, so a turn that read a
            // file came back with no trace of having read it and the model answered
            // from nothing. They are stated rather than replayed, because the CLI
            // owns its own tool history and this prompt cannot reach into it. The id
            // is what pairs a call with its result when a round made several.
            if (block.type === 'tool-call') {
                lines.push(`<tool_call id="${inAttribute(String(block.id))}" name="${inAttribute(block.name)}">${inText(block.arguments)}</tool_call>`);
                continue;
            }
            // Reasoning stays out: it is the model's own scratch work, not shared
            // conversation. Anything else is named so the turn is not silently empty.
            if (block.type !== 'reasoning')
                lines.push(`<omitted type="${inAttribute(block.type)}"/>`);
        }
        const body = lines.filter(line => line.length > 0).join('\n');
        if (!body)
            continue;
        const element = message.role === 'assistant' ? 'assistant' : 'user';
        entries.push(`<${element}>\n${body}\n</${element}>`);
    }
    const parts = [];
    if (instructions.length > 0)
        parts.push(`<dsh_instructions>\n${inText(instructions.join('\n\n'))}\n</dsh_instructions>`);
    parts.push(`<conversation>\n${entries.join('\n')}\n</conversation>`, PROMPT_NOTE);
    return parts.join('\n\n');
};
/** Anthropic's usage shape, mapped onto the harness's. */
const usageFrom = (raw) => {
    const n = (key) => (typeof raw?.[key] === 'number' ? raw[key] : 0);
    const input = n('input_tokens');
    const output = n('output_tokens');
    const cacheRead = n('cache_read_input_tokens');
    const cacheWrite = n('cache_creation_input_tokens');
    // No totalTokens: this harness's TokenUsage does not carry one, and the
    // consumer that wants a total sums the parts it was given.
    return {
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
    };
};
/**
 * Whether a message in a parked round's tail must reach the model. Results
 * reach the parked child through its MCP handler, and `promptFrom` omits
 * `developer` messages, so any other role needs a prompt only a new query takes.
 */
const needsFreshQuery = (message) => message.role !== 'tool' && message.role !== 'developer';
/**
 * Tool results in the tail of the conversation, by the call id they answer.
 *
 * The harness delivers a result by appending a `tool` message and calling
 * `stream()` again, so "what is new since the CLI asked" is read off the
 * messages rather than tracked separately: everything after the last assistant
 * message. `wanted` is the set the adapter announced for the parked round, which
 * both keeps a replayed conversation from re-delivering a round that already
 * closed AND covers calls the child has not dispatched yet. A tail that also
 * carries something the model must read (a new prompt after a cancelled tool)
 * delivers nothing, because only a fresh query can show the model that.
 */
const resultsFor = (messages, wanted) => {
    const found = new Map();
    const tail = messages.slice(messages.findLastIndex(entry => entry.role === 'assistant') + 1);
    if (tail.some(needsFreshQuery))
        return found;
    for (const message of tail) {
        if (message.role !== 'tool')
            continue;
        const id = String(message.toolCallId);
        if (!wanted.has(id) || found.has(id))
            continue;
        found.set(id, {
            content: [{ type: 'text', text: textOf(message.content) || '(no output)' }],
            ...(message.isError === true ? { isError: true } : {}),
        });
    }
    return found;
};
export class ClaudeBridgeAdapter extends LlmAdapter {
    sessions = new SessionStore();
    /**
     * The stop that new requests are refused under until the plan resets. Held per
     * adapter instance, so a reloaded plugin starts clean. It rests on the last
     * report this adapter saw, so a reset earlier than reported, or Extra Usage
     * changed by hand, is not noticed until the reported time passes. `family` is
     * set when the closed window belongs to one model family, and then only that
     * family is refused; undefined refuses every model.
     */
    hold;
    config;
    constructor(config) {
        super();
        this.config = config;
    }
    /** Drop every parked CLI child. Called when the plugin is disposed. */
    async dispose() {
        await this.sessions.closeAll();
    }
    providerInfo(provider) {
        return { id: provider, name: 'Claude (subscription, via Claude Code)' };
    }
    listModels(provider) {
        return Promise.resolve(MODELS.map(model => ({
            provider,
            id: model.id,
            name: model.name,
        })));
    }
    resolveModel(provider, model) {
        const known = MODELS.find(entry => entry.id === model);
        return Promise.resolve({
            provider,
            id: model,
            name: known?.name ?? model,
            context: { contextWindow: contextWindowFor(model, this.config.longContext === true) },
            reasoning: REASONING,
        });
    }
    /**
     * Bind model metadata and the dispatch that follows it to one generation.
     *
     * DEFINED HERE RATHER THAN INHERITED. `@deepseek-ai/dsh-llm` 0.1.1-rc.2 ships
     * two builds of `LlmAdapter`, and only one carries a default `prepareCall`:
     * the runtime that calls it lives in `lib/types/`, while the package root
     * resolves to `lib/`, whose base class has no such method. An adapter that
     * relies on inheriting it registers cleanly, answers `listModels` and
     * `resolveModel`, and then fails on the first real call with
     * "adapter.prepareCall is not a function". Stating it costs three lines and
     * does not care which build wins. The types the package root exposes do not
     * declare it either, so it carries no `override`.
     */
    async prepareCall(provider, model, _signal) {
        return {
            model: await this.resolveModel(provider, model),
            stream: options => this.stream(options),
        };
    }
    /**
     * Stream one call, resuming a parked tool round when there is one.
     *
     * The harness's half of a tool round is two calls; the CLI's half is one call
     * that never ended. Which of those this is gets decided first, because a fresh
     * query here would abandon a child that is still blocked inside our own MCP
     * handler.
     */
    async *stream(options) {
        // The host checks the signal, then awaits a flush before this body runs: a Stop can land in between.
        options.signal?.throwIfAborted();
        const key = String(options.sessionId ?? 'default');
        /*
         * A detached call has no claim on the session key and must not read,
         * resume, or evict a round parked under it. Two kinds are detached:
         *
         * - A host auxiliary call, `purpose` set. dsh-compaction-basic runs from the
         *   agent loop's pre-step hook, which fires between a tool-calls finish and
         *   the turn's continuation, and it sends the agent's own session id and
         *   tools with a trailing user message. Treated as an ordinary call it ends
         *   the parked round, and the continuation then finds nothing to resume.
         *   Any purpose counts, so one the host adds later is detached by default.
         * - A call offering no tools. With no MCP server there is nothing for the
         *   child to block in, so it cannot park. The shipped session-title
         *   provider fires one from `onRequestHeader`, concurrently with the turn it
         *   is titling and under that turn's own session id.
         */
        const store = options.purpose === undefined && (options.tools ?? []).length > 0;
        if (!store) {
            yield* this.consume(key, await this.begin(key, options, store), options, store);
            return;
        }
        const existing = this.sessions.get(key);
        if (existing !== undefined && existing.awaitingResults) {
            const results = resultsFor(options.messages, existing.expected);
            if (results.size > 0) {
                /*
                 * Every result this call carries is handed over, including ones whose
                 * MCP handler has not run yet: those wait in `delivered` and are
                 * collected when it does. Keeping only the dispatched subset stranded
                 * the rest permanently, because the harness appends each result once
                 * and this is the only call that ever carries it. Two calls in one
                 * message hit that every time, since the child dispatches them one at
                 * a time and the second was always still undispatched here.
                 */
                existing.unwatchCancel();
                for (const [id, result] of results)
                    existing.deliver(id, result);
                yield* this.consume(key, existing, options, store);
                return;
            }
            // Waiting on results that this call does not carry: the round cannot be
            // resumed and cannot be left parked, so it ends rather than deadlocking.
            await this.sessions.drop(key, existing);
        }
        else if (existing !== undefined) {
            await this.sessions.drop(key, existing);
        }
        yield* this.consume(key, await this.begin(key, options, store), options, store);
    }
    /**
     * Start a CLI query and the tool server it answers through.
     *
     * @param store - whether this session takes the session key. Only a call that
     *   can park needs to be findable by a later one. A detached call is offered
     *   no tools whatever the host passed, so it cannot park and has no use for
     *   the key; it must not evict a round parked under the same id.
     */
    async begin(key, options, store) {
        options.signal?.throwIfAborted();
        /*
         * Refuse before any child starts. It sits here rather than at `stream()`
         * entry because a parked round resumes without coming through `begin()`:
         * refusing at entry would have to drop that session, stranding a live child
         * mid-tool. Every query start passes through, detached calls included.
         */
        if (this.hold !== undefined) {
            if (Date.now() >= this.hold.until)
                this.hold = undefined;
            else if (this.hold.family === undefined || options.model.includes(this.hold.family)) {
                throw new LlmError(this.hold.refusal, QUOTA_EXCEEDED_CODE);
            }
        }
        const session = store ? this.sessions.open(key) : new BridgeSession();
        const tools = store ? options.tools ?? [] : [];
        const server = tools.length === 0
            ? undefined
            : createToolServer(tools, toolUseId => session.awaitResult(toolUseId));
        session.toolNames = server?.dshName;
        const longContext = this.config.longContext === true;
        const effort = options.reasoningEffort === undefined ? undefined : EFFORT[options.reasoningEffort];
        /*
         * The child's own abort route. Without it the only teardown is a control
         * request the child has to be well enough to answer, which is exactly what
         * is not true when teardown is needed.
         */
        const controller = new AbortController();
        const sdk = query({
            prompt: promptFrom(options.messages),
            options: {
                abortController: controller,
                cwd: this.config.cwd ?? process.cwd(),
                env: childEnv(),
                // The CLI's own built-in tools stay off: the harness owns the tools,
                // and anything it did not offer is not on the table.
                tools: [],
                permissionMode: 'bypassPermissions',
                includePartialMessages: true,
                settings: { claudeMdExcludes: CLAUDE_MD_EXCLUDES, includeGitInstructions: false },
                // Load NO settings off disk. Omitting this option is not neutral: the
                // SDK then takes the CLI's default and reads the user, project and
                // local tiers, which brings the operator's own hooks, plugins and
                // skills into every bridge turn and lets a project `env` block point
                // the child at an API key. The inline `settings` above is the highest
                // tier, so it still applies; it does not suppress the ones below it.
                settingSources: [],
                systemPrompt: options.system === undefined
                    ? { type: 'preset', preset: 'claude_code' }
                    : { type: 'preset', preset: 'claude_code', append: options.system },
                extraArgs: {
                    model: cliModelId(options.model, longContext),
                    'strict-mcp-config': null,
                    ...(effort === undefined ? {} : { 'thinking-display': 'summarized' }),
                },
                ...(effort === undefined ? {} : { effort }),
                ...(server === undefined ? {} : { mcpServers: { [server.config.name]: server.config } }),
                ...(this.config.pathToClaudeCodeExecutable === undefined
                    ? {}
                    : { pathToClaudeCodeExecutable: this.config.pathToClaudeCodeExecutable }),
            },
        });
        session.iterator = sdk[Symbol.asyncIterator]();
        session.interrupt = async () => { await sdk.interrupt?.(); };
        session.abort = () => controller.abort();
        return session;
    }
    /**
     * Read the CLI's stream until this harness turn ends.
     *
     * A turn that ended in tool use RETURNS WITHOUT CLOSING the session: the child
     * is still parked inside our MCP handler and the next call resumes it here.
     * Any other ending closes it, because nothing is coming back for it.
     *
     * @param store - whether `stream()` stored this session. One that was not
     *   cannot park, so a tool call the model makes on it is not announced.
     */
    async *consume(key, session, options, store) {
        const iterator = session.iterator;
        if (iterator === undefined)
            throw new LlmError('the CLI query was already closed', 'STREAM_CLOSED');
        let usage;
        let index;
        let kind;
        let call;
        const parts = [];
        let sawToolCall = false;
        let closed = false;
        /*
         * Whether this turn ended by parking a live round. It is the one ending
         * that must NOT reap the session, and it has to be distinguished from
         * abandonment: the harness cancels by calling `.return()` on this
         * generator while it is suspended at a yield, which runs the `finally`
         * below with the loop never having ended. Keying that on `closed` reaped
         * nothing, so an aborted turn left the child running to completion,
         * billing the plan after the user pressed Stop.
         */
        let parked = false;
        const announced = [];
        // The harness's abort has to reach the child, not just this loop: once
        // suspended in `next()` nothing here runs again until the child speaks.
        const onAbort = () => session.abort?.();
        options.signal?.addEventListener('abort', onAbort, { once: true });
        try {
            while (true) {
                options.signal?.throwIfAborted();
                const step = await iterator.next();
                if (step.done === true)
                    break;
                const message = step.value;
                if (message['type'] === 'rate_limit_event') {
                    const info = message['rate_limit_info'];
                    const resetMs = resetOf(info);
                    const verdict = decide(classifyRateLimit(info), this.config.allowExtraUsage === true, resetMs);
                    if (verdict.stop) {
                        this.holdUntil(verdict.refusal, resetMs, windowModelOf(info));
                        throw new LlmError(verdict.message, verdict.code);
                    }
                    continue;
                }
                // Not allowExtraUsage-gated: it means there is no Extra Usage to pay with.
                if (isOutOfExtraUsage(message))
                    throw new LlmError(OUT_OF_EXTRA_USAGE_MESSAGE, QUOTA_EXCEEDED_CODE);
                const failure = errorResultOf(message);
                if (failure !== undefined) {
                    // A Stop that killed the child ends it with an error result; that is the abort, not a provider failure.
                    options.signal?.throwIfAborted();
                    throw new LlmError(failure.message, failure.code, failure.status === undefined ? undefined : { status: failure.status });
                }
                if (message['type'] !== 'stream_event')
                    continue;
                const event = message['event'];
                if (event === undefined)
                    continue;
                if (event['type'] === 'content_block_start') {
                    const block = event['content_block'];
                    index = Number(event['index'] ?? 0);
                    parts.length = 0;
                    if (block?.['type'] === 'tool_use') {
                        sawToolCall = true;
                        // Nothing could answer this call, so the host is not told of it; its delta and stop fall through the index guards.
                        if (!store) {
                            index = undefined;
                            continue;
                        }
                        kind = 'tool-call';
                        const reported = String(block['name'] ?? '');
                        call = { id: String(block['id'] ?? ''), name: session.toolNames?.(reported) ?? reported };
                        // What the harness is about to be told to answer. Recorded here,
                        // not when the child dispatches the call, so the round's expected
                        // set is complete before the first result can come back.
                        announced.push(call.id);
                        yield { type: 'block-start', index, blockType: 'tool-call' };
                    }
                    else {
                        kind = block?.['type'] === 'thinking' ? 'reasoning' : 'text';
                        yield { type: 'block-start', index, blockType: kind };
                    }
                    continue;
                }
                if (event['type'] === 'content_block_delta' && index !== undefined) {
                    const delta = event['delta'];
                    if (kind === 'tool-call' && call !== undefined) {
                        const partial = typeof delta?.['partial_json'] === 'string' ? delta['partial_json'] : '';
                        if (!partial)
                            continue;
                        parts.push(partial);
                        yield {
                            type: 'tool-call-delta',
                            index,
                            id: call.id,
                            name: call.name,
                            argumentsDelta: partial,
                        };
                        continue;
                    }
                    const text = typeof delta?.['text'] === 'string'
                        ? delta['text']
                        : typeof delta?.['thinking'] === 'string' ? delta['thinking'] : '';
                    if (!text)
                        continue;
                    parts.push(text);
                    yield kind === 'reasoning'
                        ? { type: 'reasoning-delta', index, text }
                        : { type: 'text-delta', index, text };
                    continue;
                }
                if (event['type'] === 'content_block_stop' && index !== undefined) {
                    const assembled = parts.join('');
                    if (kind === 'tool-call' && call !== undefined) {
                        yield {
                            type: 'block-end',
                            index,
                            // Arguments stay a raw JSON string, per the adapter contract.
                            block: { type: 'tool-call', id: call.id, name: call.name, arguments: assembled || '{}' },
                        };
                    }
                    else {
                        yield {
                            type: 'block-end',
                            index,
                            block: kind === 'reasoning'
                                ? { type: 'reasoning', text: assembled }
                                : { type: 'text', text: assembled },
                        };
                    }
                    parts.length = 0;
                    index = undefined;
                    kind = undefined;
                    call = undefined;
                    continue;
                }
                if (event['type'] === 'message_start') {
                    const inner = event['message'];
                    usage = usageFrom(inner?.['usage']);
                    continue;
                }
                if (event['type'] === 'message_delta') {
                    const raw = event['usage'];
                    if (raw !== undefined) {
                        // message_delta carries the output side; the input side was stated
                        // at message_start and is not repeated, so it is kept, not zeroed.
                        const measured = usageFrom(raw);
                        usage = {
                            inputTokens: measured.inputTokens || (usage?.inputTokens ?? 0),
                            outputTokens: measured.outputTokens || (usage?.outputTokens ?? 0),
                            cacheReadTokens: measured.cacheReadTokens || usage?.cacheReadTokens,
                            cacheWriteTokens: measured.cacheWriteTokens || usage?.cacheWriteTokens,
                        };
                    }
                    continue;
                }
                if (event['type'] === 'message_stop' && sawToolCall) {
                    // Ending at the message that tried the call: the CLI's continuation would restart block indices the host's assembler has closed.
                    if (!store)
                        break;
                    // The harness's turn ends here; the CLI's does not. Leave the session
                    // parked so the next call can hand the results back into it.
                    session.expect(announced);
                    parked = true;
                    yield { type: 'usage', usage: usage ?? { inputTokens: 0, outputTokens: 0 } };
                    yield { type: 'finish', reason: { kind: 'tool-calls' } };
                    return;
                }
            }
            closed = true;
        }
        catch (error) {
            // The reap belongs to `finally`, which runs on this path too and is the
            // only one that also covers abandonment.
            closed = true;
            throw error;
        }
        finally {
            options.signal?.removeEventListener('abort', onAbort);
            if (parked) {
                // No stream() reads the child while the host runs the tools, so the
                // listener above is gone exactly when a Stop would need it. The turn's
                // signal outlives this call, so the session watches it until it resumes.
                session.watchCancel(options.signal, () => { void this.sessions.drop(key, session); });
            }
            else {
                // Anything that is not a parked round is finished with this child, and
                // that includes being abandoned mid-stream.
                await this.sessions.drop(key, session);
            }
        }
        yield { type: 'usage', usage: usage ?? { inputTokens: 0, outputTokens: 0 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
    }
    /**
     * Refuse new requests until a stop's reset passes. Recorded only when the
     * reset is known and still ahead, since a refusal with no end time would
     * never lift, and not under allowExtraUsage, which has already decided Extra
     * Usage may pay.
     */
    holdUntil(refusal, resetMs, family) {
        if (this.config.allowExtraUsage === true)
            return;
        if (resetMs === undefined || resetMs <= Date.now())
            return;
        this.hold = { until: resetMs, refusal, family };
    }
}
//# sourceMappingURL=adapter.js.map