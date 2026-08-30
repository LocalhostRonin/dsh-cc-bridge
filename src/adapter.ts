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

import { query } from '@anthropic-ai/claude-agent-sdk'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock, GenerateOptions, LlmModelInfo, LlmProviderInfo,
  LlmResolvedModelInfo, StreamChunk, TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { MODELS, EFFORT, cliModelId, contextWindowFor } from './models.ts'
import { createToolServer } from './tools.ts'
import type { McpResult } from './tools.ts'
import { SessionStore } from './session.ts'
import type { BridgeSession } from './session.ts'
import type { BridgeConfig } from './config.ts'

/**
 * Environment the CLI child runs with.
 *
 * Both entries hand a decision back to the harness that the CLI would otherwise
 * make for itself: it must not discover its own connected MCP servers, and it
 * must not compact, because compaction here belongs to whatever the profile
 * mounted for it (dsh-fold, say) rather than to the model's own runtime.
 */
const CHILD_ENV = { ENABLE_CLAUDEAI_MCP_SERVERS: '0', DISABLE_AUTO_COMPACT: '1' }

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
] as const

/**
 * The child's environment: this process's, minus anything that would redirect
 * authentication, plus the decisions the harness makes rather than the CLI.
 */
const childEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...CHILD_ENV }
  // Deleted, not set to undefined: an undefined value survives as the string
  // "undefined" through some spawn paths, which reads as a configured value.
  for (const name of AUTH_REDIRECTS) delete env[name]
  return env
}

/** The CLI's preset would otherwise read the user's own instruction files. */
const CLAUDE_MD_EXCLUDES = ['**/CLAUDE.md', '**/.claude/rules/**']

/** Text of a block set, ignoring blocks that carry no words. */
const textOf = (content: readonly ContentBlock[]): string => content
  .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
  .map(block => block.text)
  .join('\n')

/**
 * Render the conversation as one prompt.
 *
 * A NAMED LIMITATION, not an oversight. The CLI owns its own session history
 * and the faithful way to carry a conversation into it is to write its session
 * file and resume, which is what the Pi bridge does. This build states the turns
 * inline instead, so the model sees the whole conversation but the CLI's prefix
 * cache sees a new one each turn. That is correct and expensive, in that order.
 */
const promptFrom = (messages: readonly { role: string; content: ContentBlock[] }[]): string => {
  const turns: string[] = []
  for (const message of messages) {
    const text = textOf(message.content)
    if (!text) continue
    turns.push(message.role === 'assistant' ? `Assistant: ${text}` : `Human: ${text}`)
  }
  return turns.join('\n\n')
}

/** Anthropic's usage shape, mapped onto the harness's. */
const usageFrom = (raw: Record<string, unknown> | undefined): TokenUsage => {
  const n = (key: string): number => (typeof raw?.[key] === 'number' ? raw[key] : 0)
  const input = n('input_tokens')
  const output = n('output_tokens')
  const cacheRead = n('cache_read_input_tokens')
  const cacheWrite = n('cache_creation_input_tokens')
  // No totalTokens: this harness's TokenUsage does not carry one, and the
  // consumer that wants a total sums the parts it was given.
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  }
}

/**
 * Tool results in the tail of the conversation, by the call id they answer.
 *
 * The harness delivers a result by appending a message and calling `stream()`
 * again, so "what is new since the CLI asked" is read off the messages rather
 * than tracked separately. Only ids the session is actually waiting on are
 * taken, which is what keeps a replayed conversation from re-delivering a
 * round that already closed.
 */
const resultsFor = (
  messages: readonly { content: ContentBlock[] }[],
  wanted: ReadonlySet<string>,
): Map<string, McpResult> => {
  const found = new Map<string, McpResult>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'tool-result') continue
      const id = String(block.toolCallId)
      if (!wanted.has(id) || found.has(id)) continue
      found.set(id, {
        content: [{ type: 'text', text: textOf(block.content) || '(no output)' }],
        ...(block.isError === true ? { isError: true } : {}),
      })
    }
  }
  return found
}

export class ClaudeBridgeAdapter extends LlmAdapter {
  private readonly sessions = new SessionStore()

  constructor(private readonly config: BridgeConfig) { super() }

  /** Drop every parked CLI child. Called when the plugin is disposed. */
  async dispose(): Promise<void> {
    await this.sessions.closeAll()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Claude (subscription, via Claude Code)' }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(MODELS.map(model => ({
      provider,
      id: model.id,
      name: model.name,
    })))
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const known = MODELS.find(entry => entry.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: known?.name ?? model,
      context: { contextWindow: contextWindowFor(model, this.config.longContext === true) },
    })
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
  async prepareCall(
    provider: string, model: string, _signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options),
    }
  }

  /**
   * Stream one call, resuming a parked tool round when there is one.
   *
   * The harness's half of a tool round is two calls; the CLI's half is one call
   * that never ended. Which of those this is gets decided first, because a fresh
   * query here would abandon a child that is still blocked inside our own MCP
   * handler.
   */
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const key = String(options.sessionId ?? 'default')
    const existing = this.sessions.get(key)

    if (existing !== undefined && existing.awaitingResults) {
      const results = resultsFor(options.messages, existing.outstanding)
      if (results.size > 0) {
        for (const [id, result] of results) existing.deliver(id, result)
        yield * this.consume(key, existing, options)
        return
      }
      // Waiting on results that this call does not carry: the round cannot be
      // resumed and cannot be left parked, so it ends rather than deadlocking.
      await this.sessions.drop(key)
    } else if (existing !== undefined) {
      await this.sessions.drop(key)
    }

    yield * this.consume(key, await this.begin(key, options), options)
  }

  /** Start a CLI query and the tool server it answers through. */
  private async begin(key: string, options: GenerateOptions): Promise<BridgeSession> {
    const session = this.sessions.open(key)
    const tools = options.tools ?? []
    const server = tools.length === 0
      ? undefined
      : createToolServer(tools, toolUseId => session.awaitResult(toolUseId))
    session.toolNames = server?.dshName

    const longContext = this.config.longContext === true
    const effort = options.reasoningEffort === undefined ? undefined : EFFORT[options.reasoningEffort]
    const sdk = query({
      prompt: promptFrom(options.messages),
      options: {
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
    } as Parameters<typeof query>[0])

    session.iterator = (sdk as AsyncIterable<unknown>)[Symbol.asyncIterator]()
    session.interrupt = async () => { await (sdk as { interrupt?: () => Promise<void> }).interrupt?.() }
    return session
  }

  /**
   * Read the CLI's stream until this harness turn ends.
   *
   * A turn that ended in tool use RETURNS WITHOUT CLOSING the session: the child
   * is still parked inside our MCP handler and the next call resumes it here.
   * Any other ending closes it, because nothing is coming back for it.
   */
  private async * consume(
    key: string, session: BridgeSession, options: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    const iterator = session.iterator
    if (iterator === undefined) throw new LlmError('the CLI query was already closed', 'STREAM_CLOSED')

    let usage: TokenUsage | undefined
    let index: number | undefined
    let kind: 'text' | 'reasoning' | 'tool-call' | undefined
    let call: { id: string; name: string } | undefined
    const parts: string[] = []
    let sawToolCall = false
    let closed = false

    try {
      while (true) {
        options.signal?.throwIfAborted()
        const step = await iterator.next()
        if (step.done === true) break
        const message = step.value as Record<string, unknown>

        if (message['type'] === 'rate_limit_event') {
          const info = message['rate_limit_info'] as Record<string, unknown> | undefined
          if (info?.['status'] === 'rejected') {
            throw new LlmError(
              `Claude rate limited this account until ${String(info['resetsAt'])}.`, 'RATE_LIMIT')
          }
          continue
        }
        if (message['type'] !== 'stream_event') continue
        const event = message['event'] as Record<string, unknown> | undefined
        if (event === undefined) continue

        if (event['type'] === 'content_block_start') {
          const block = event['content_block'] as Record<string, unknown> | undefined
          index = Number(event['index'] ?? 0)
          parts.length = 0
          if (block?.['type'] === 'tool_use') {
            kind = 'tool-call'
            sawToolCall = true
            const reported = String(block['name'] ?? '')
            call = { id: String(block['id'] ?? ''), name: session.toolNames?.(reported) ?? reported }
            yield { type: 'block-start', index, blockType: 'tool-call' }
          } else {
            kind = block?.['type'] === 'thinking' ? 'reasoning' : 'text'
            yield { type: 'block-start', index, blockType: kind }
          }
          continue
        }

        if (event['type'] === 'content_block_delta' && index !== undefined) {
          const delta = event['delta'] as Record<string, unknown> | undefined
          if (kind === 'tool-call' && call !== undefined) {
            const partial = typeof delta?.['partial_json'] === 'string' ? delta['partial_json'] : ''
            if (!partial) continue
            parts.push(partial)
            yield {
              type: 'tool-call-delta',
              index,
              id: call.id as never,
              name: call.name,
              argumentsDelta: partial,
            }
            continue
          }
          const text = typeof delta?.['text'] === 'string'
            ? delta['text']
            : typeof delta?.['thinking'] === 'string' ? delta['thinking'] : ''
          if (!text) continue
          parts.push(text)
          yield kind === 'reasoning'
            ? { type: 'reasoning-delta', index, text }
            : { type: 'text-delta', index, text }
          continue
        }

        if (event['type'] === 'content_block_stop' && index !== undefined) {
          const assembled = parts.join('')
          if (kind === 'tool-call' && call !== undefined) {
            yield {
              type: 'block-end',
              index,
              // Arguments stay a raw JSON string, per the adapter contract.
              block: { type: 'tool-call', id: call.id as never, name: call.name, arguments: assembled || '{}' },
            }
          } else {
            yield {
              type: 'block-end',
              index,
              block: kind === 'reasoning'
                ? { type: 'reasoning', text: assembled }
                : { type: 'text', text: assembled },
            }
          }
          parts.length = 0
          index = undefined
          kind = undefined
          call = undefined
          continue
        }

        if (event['type'] === 'message_start') {
          const inner = event['message'] as Record<string, unknown> | undefined
          usage = usageFrom(inner?.['usage'] as Record<string, unknown> | undefined)
          continue
        }

        if (event['type'] === 'message_delta') {
          const raw = event['usage'] as Record<string, unknown> | undefined
          if (raw !== undefined) {
            // message_delta carries the output side; the input side was stated
            // at message_start and is not repeated, so it is kept, not zeroed.
            const measured = usageFrom(raw)
            usage = {
              inputTokens: measured.inputTokens || (usage?.inputTokens ?? 0),
              outputTokens: measured.outputTokens || (usage?.outputTokens ?? 0),
              cacheReadTokens: measured.cacheReadTokens || usage?.cacheReadTokens,
              cacheWriteTokens: measured.cacheWriteTokens || usage?.cacheWriteTokens,
            }
          }
          continue
        }

        if (event['type'] === 'message_stop' && sawToolCall) {
          // The harness's turn ends here; the CLI's does not. Leave the session
          // parked so the next call can hand the results back into it.
          yield { type: 'usage', usage: usage ?? { inputTokens: 0, outputTokens: 0 } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
      }
      closed = true
    } catch (error) {
      closed = true
      await this.sessions.drop(key)
      throw error
    } finally {
      if (closed) await this.sessions.drop(key)
    }

    yield { type: 'usage', usage: usage ?? { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
