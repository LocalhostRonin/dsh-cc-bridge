#!/usr/bin/env node
/**
 * A fake `dsh --profile acp`, for tests of the live-compat driver: it speaks ACP on stdio, writes the observer's events to
 * fd 3, and makes the decisions the continuity rule makes. FAKE_DSH_FLAW breaks it on purpose, one way per value:
 * `resume-after-cancel` (the call after a cancel resumes), `no-cancel` (the cancel is ignored and the reply ends), `garbage`
 * (a line on fd 3 that is not an event), `bash-tool` (the tool round asks to run `bash`, not `read`), `loop-tools` (a tool step
 * goes on making tool rounds until it is cancelled), `ignore-eof` (closing its input does not end it, and a `sleep` in its
 * process group outlives it, as a CLI under a stuck dsh would), `leaves-child` (closing its input ends it, but a `sleep` it started in
 * its group outlives it, as a CLI under a dsh that crashed would), `stall-boot`, `stall-initialize` and `stall-session-new` (it
 * stops answering at that point and writes a file named `stalled` into its working directory, so a test can send a signal while
 * the harness is waiting there). FAKE_DSH_WRITES_INTO_HOME=1 makes it keep writing files into DSH_HOME, as a real dsh does while it runs.
 * FAKE_DSH_PACE_MS makes it wait that long before it says it is up and before every request, so a test can signal the harness in the middle of a run that would otherwise be over in a blink.
 * FAKE_DSH_HOLD_AT=boot (before it says it is up) or =n (request n, once it is paced) makes it wait until a file named `release` is in its working
 * directory, so a run cannot end before the test has signalled it (or released it), however long the test itself is kept waiting.
 * Files in its working directory say where it is: `ready` and `eof` hold its pid (which is its group's id), `ready` once it is running
 * and `eof` when its input has closed; `held` (a request is waiting for `release`) and `looping` (a tool step began its first round
 * under the `loop-tools` flaw) are empty. A reply that is being cancelled streams until the cancel arrives.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const flaw = process.env.FAKE_DSH_FLAW
const PACE_MS = Number(process.env.FAKE_DSH_PACE_MS ?? 0)
const HOLD_AT = process.env.FAKE_DSH_HOLD_AT
const DELTA_MS = 5
// Only a bound for a run nobody cancels: a reply that waits for its cancel must not end by itself while the harness is still on its way to send it
const MAX_DELTAS = 12_000
const DELTAS_AFTER_IGNORED_CANCEL = 20
const WRITE_DIRS = 20
const LOOP_ROUNDS = 40
const tool = flaw === 'bash-tool' ? 'bash' : 'read'

const mark = (name, text = String(process.pid)) => writeFileSync(join(process.cwd(), name), text)

mark('ready')

const stalls = at => {
  if (flaw !== `stall-${at}`) return false
  writeFileSync(join(process.cwd(), 'stalled'), at)
  return true
}

// A dsh that ignores the end of its input stays alive until it is killed, also when the harness that held its pipes is gone and a write to them fails.
const stuck = flaw === 'ignore-eof'
const survive = write => {
  try {
    write()
  } catch (error) {
    if (!stuck) throw error
  }
}
const observe = event => { survive(() => writeSync(3, `${JSON.stringify(event)}\n`)) }
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
process.stdout.on('error', error => {
  if (!stuck) throw error
})
const update = (sessionId, body) => send({ method: 'session/update', params: { sessionId, update: body } })

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

const holdUntilReleased = async () => {
  mark('held', '')
  while (!existsSync(join(process.cwd(), 'release'))) await pause(10)
}

let lastEnd = 'none'
let cancelled = false
let attempts = 0
let sessionId = '0000-fake-session-0000'
const answers = new Map()
let calls = 0

const decide = () => {
  if (lastEnd === 'aborted' && flaw === 'resume-after-cancel') return 'mode=resume reason=prefix from=9'
  if (lastEnd === 'clean-end') return 'mode=resume reason=prefix from=5'
  if (lastEnd === 'tool-calls') return 'mode=deliver reason=prefix from=7'
  return 'mode=fresh reason=no-record'
}

const attempt = async body => {
  await pause(PACE_MS)
  attempts += 1
  if (String(attempts) === HOLD_AT) await holdUntilReleased()
  const id = `attempt-${attempts}`
  observe({ t: 'log', level: 'info', logger: 'claude-bridge', text: `claude-bridge session: ${decide()} session=${sessionId.slice(-8)}` })
  observe({ t: 'frame', frame: 'start', attempt: id })
  const outcome = await body(id)
  observe({ t: 'frame', frame: 'end', attempt: id, outcome: outcome === 'aborted' ? 'aborted' : 'committed' })
  lastEnd = outcome
}

const say = text => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })

const writeHome = home => {
  let written = 0
  const next = () => {
    const dir = join(home, `cache-${written % WRITE_DIRS}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `state-${written += 1}`), 'x')
    setImmediate(next)
  }
  next()
}
if (process.env.FAKE_DSH_WRITES_INTO_HOME === '1' && process.env.DSH_HOME !== undefined) writeHome(process.env.DSH_HOME)

const askPermission = callId => new Promise(resolve => {
  const id = 9000 + (calls += 1)
  answers.set(id, resolve)
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: callId }, options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] } })
})

const prompt = async text => {
  cancelled = false
  if (flaw === 'garbage') writeSync(3, 'this is not an observer event\n')
  const files = [...text.matchAll(/\/\S+\.txt/g)].map(found => found[0])
  if (files.length > 0 && flaw === 'loop-tools') {
    for (let round = 0; round < LOOP_ROUNDS && !cancelled; round++) {
      if (round === 0) mark('looping', '')
      const id = `call-${calls += 1}`
      await attempt(async () => {
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, title: tool, kind: 'other', status: 'in_progress' })
        return 'tool-calls'
      })
      const outcome = await askPermission(id)
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: outcome === 'allow-once' ? 'completed' : 'failed' })
    }
    return cancelled ? 'cancelled' : 'end_turn'
  }
  if (files.length > 0) {
    const ids = files.map(() => `call-${calls += 1}`)
    await attempt(async () => {
      for (const id of ids) update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, title: tool, kind: 'other', status: 'in_progress' })
      return 'tool-calls'
    })
    for (const id of ids) {
      const outcome = await askPermission(id)
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: outcome === 'allow-once' ? 'completed' : 'failed' })
    }
    await attempt(async () => {
      say('SEEN')
      return 'clean-end'
    })
    return 'end_turn'
  }
  if (/Count from 1 to/.test(text)) {
    let stop = 'end_turn'
    await attempt(async id => {
      let ignored = 0
      for (let delta = 0; delta < MAX_DELTAS; delta++) {
        if (cancelled && flaw !== 'no-cancel') {
          stop = 'cancelled'
          return 'aborted'
        }
        if (cancelled && (ignored += 1) > DELTAS_AFTER_IGNORED_CANCEL) break
        observe({ t: 'chunk', attempt: id, kind: 'text-delta' })
        await pause(DELTA_MS)
      }
      return 'clean-end'
    })
    return stop
  }
  await attempt(async () => {
    say('ACK')
    return 'clean-end'
  })
  return 'end_turn'
}

const methods = {
  initialize: () => ({ protocolVersion: 1 }),
  'session/new': () => {
    sessionId = `00000000-0000-4000-8000-${String(process.pid).padStart(12, '0')}`
    const value = JSON.stringify(['livecompat-stub', 'stub-1'])
    return { sessionId, configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: value, options: [{ group: 'livecompat-stub', name: 'Stub', options: [{ value, name: 'Stub' }] }] }] }
  },
  'session/prompt': async params => ({ stopReason: await prompt(params.prompt[0].text) }),
  'session/close': () => null,
}

if (flaw === 'ignore-eof') {
  spawn('sleep', ['60'], { stdio: 'ignore' })
  const keepAlive = () => setTimeout(keepAlive, 1000)
  keepAlive()
}

if (!stalls('boot')) {
  await pause(PACE_MS)
  if (HOLD_AT === 'boot') await holdUntilReleased()
  observe({ t: 'observer-up' })
}
createInterface({ input: process.stdin }).on('line', async line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize' && stalls('initialize')) return
  if (message.method === 'session/new' && stalls('session-new')) return
  if (message.method === 'session/cancel') {
    cancelled = true
  } else if (message.method === undefined) {
    answers.get(message.id)?.(message.result.outcome.optionId)
  } else {
    send({ id: message.id, result: await methods[message.method](message.params) })
  }
}).on('close', () => {
  mark('eof')
  if (flaw === 'leaves-child') spawn('sleep', ['60'], { stdio: 'ignore' })
  if (flaw !== 'ignore-eof') process.exit(0)
})
