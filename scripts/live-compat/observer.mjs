/**
 * Runs inside dsh, as a plugin the harness's patch inserts. It writes what the harness cannot see from outside to fd 3, a
 * pipe the harness reads: the bridge's log lines, and dsh's own stream frames (an attempt starting, a chunk, an attempt
 * ending). Stdout belongs to ACP and is never written.
 */

import { writeSync } from 'node:fs'
import { format } from 'node:util'

export const name = 'livecompat-observer'

const send = event => {
  try {
    writeSync(3, `${JSON.stringify(event)}\n`)
  } catch {
    // fd 3 is closed once the harness has stopped listening; nothing is left to tell.
  }
}

export function apply(ctx) {
  send({ t: 'observer-up' })
  ctx.logger.exporter({
    levels: { default: 3 },
    export: ({ type, name: logger, args }) => {
      const text = format(...args)
      if (type === 'warn' || type === 'error' || text.includes('claude-bridge')) send({ t: 'log', level: type, logger, text })
    },
  })
  ctx.on('agent/assistant-stream', ({ frame }) => {
    const attempt = String(frame.attemptId)
    if (frame.type === 'chunk') send({ t: 'chunk', attempt, kind: frame.chunk.type })
    else send({ t: 'frame', frame: frame.type, attempt, outcome: frame.outcome?.kind })
  })
}
