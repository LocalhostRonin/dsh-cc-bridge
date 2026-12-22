/**
 * Turns the raw recordings from record-sdk-stream.mjs into the fixtures committed under tests/fixtures.
 *
 * What stays is the wire shape: every field, its type and the order of the messages. What goes is anything that
 * names the account or the machine: session ids, uuids, request and message ids, timestamps, the plan windows'
 * reset times and utilization, the usage-scope ids, the wall-clock time a request was sent, the thinking
 * signature, the working directory and any path under the home directory. Identifiers become numbered
 * placeholders, one number per distinct value, so two messages that shared an id still share one. Token counts
 * and costs stay.
 *
 * It scans every output for anything that looks like a leak before it writes any: on a hit it writes nothing,
 * names the pattern and the scenario (never the matched text) and exits 1. tests/replay.test.mjs runs the same
 * patterns over the committed fixtures.
 *
 * Run: node scripts/sanitize-sdk-stream.mjs <rawDir> <outDir> <cwd the recorder used>
 */

import { readdirSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const FIXTURE_HOME = '/home/fixture'
const FIXTURE_CWD = '/tmp/fixture-cwd'
const FIXTURE_TIME = '2000-01-01T00:00:00.000Z'
const FIXTURE_EPOCH_SECONDS = 4_102_444_800
const FIXTURE_EPOCH_MILLISECONDS = FIXTURE_EPOCH_SECONDS * 1000

const SDK_PACKAGE = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8'))

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const PREFIXED_IDS = [/\btoolu_[A-Za-z0-9]{16,}\b/g, /\bmsg_[A-Za-z0-9]{16,}\b/g, /\breq_[A-Za-z0-9]{16,}\b/g]
const ISO_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g

const replaced = {
  signature: 'fixture-signature',
  messaging_socket_path: '/tmp/cc-socks/fixture.sock',
  resetsAt: FIXTURE_EPOCH_SECONDS,
  overageResetsAt: FIXTURE_EPOCH_SECONDS,
  resets_at: FIXTURE_EPOCH_SECONDS,
  request_sent_wall_ms: FIXTURE_EPOCH_MILLISECONDS,
  utilization: 0.25,
}

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value)

const sanitizerFor = paths => {
  const seen = new Map()
  const counts = new Map()
  const placeholder = (kind, value, make) => {
    const key = `${kind}:${value}`
    if (!seen.has(key)) {
      const n = (counts.get(kind) ?? 0) + 1
      counts.set(kind, n)
      seen.set(key, make(n))
    }
    return seen.get(key)
  }
  const text = value => {
    let out = value
    for (const [from, to] of paths) out = out.replaceAll(from, to)
    out = out.replace(UUID, uuid => placeholder('uuid', uuid.toLowerCase(), n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`))
    for (const pattern of PREFIXED_IDS) {
      out = out.replace(pattern, id => placeholder(id.split('_')[0], id, n => `${id.split('_')[0]}_fixture_${n}`))
    }
    return out.replace(ISO_TIME, FIXTURE_TIME)
  }
  const scopeId = id => placeholder('scope', id, n => `scope_fixture_${n}`)
  const walk = (value, key) => {
    if (key !== undefined && Object.hasOwn(replaced, key) && typeof value === typeof replaced[key]) return replaced[key]
    if (key === 'usageScopes' && isRecord(value)) {
      return Object.fromEntries(Object.entries(value).map(([group, scopes]) => [
        text(group),
        isRecord(scopes) ? Object.fromEntries(Object.entries(scopes).map(([id, inner]) => [scopeId(id), walk(inner)])) : walk(scopes),
      ]))
    }
    if (typeof value === 'string') return text(value)
    if (Array.isArray(value)) return value.map(item => walk(item))
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([name, inner]) => [text(name), walk(inner, name)]))
    }
    return value
  }
  return entry => walk(entry)
}

const fixtureLine = (entry, sanitize) => {
  switch (entry.kind) {
    case 'query':
      return sanitize({ kind: 'query', model: entry.model, effort: entry.effort, thinkingDisplay: entry.thinkingDisplay })
    case 'sdk':
    case 'mcp':
    case 'mcp-result':
    case 'end':
    case 'chunks': {
      return sanitize(Object.fromEntries(Object.entries(entry).filter(([name]) => name !== 'at')))
    }
    default:
      return undefined
  }
}

const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Home names that are also words every recording carries ("type":"user", claude-*): a word scan for one hits
// everything, and the home-directory and /Users|/home patterns still catch the path form.
export const WIRE_WORD_ACCOUNT_NAMES = new Set(['user', 'claude', 'assistant', 'system'])

// A 10-digit (seconds) or 13-digit (milliseconds) integer is a real epoch time unless it is one of the two fixture
// values. A digit or a decimal point before it rules out the fractional digits of a cost.
const NOT_FIXTURE_EPOCH = new RegExp(`(?<![\\d.])(?!(?:${FIXTURE_EPOCH_MILLISECONDS}|${FIXTURE_EPOCH_SECONDS})(?!\\d))\\d{10}(?:\\d{3})?(?!\\d)`)

const scopeIdsIn = (value, ids = []) => {
  if (Array.isArray(value)) value.forEach(item => scopeIdsIn(item, ids))
  else if (isRecord(value)) {
    for (const [name, inner] of Object.entries(value)) {
      if (name === 'usageScopes' && isRecord(inner)) ids.push(...Object.values(inner).filter(isRecord).flatMap(group => Object.keys(group)))
      scopeIdsIn(inner, ids)
    }
  }
  return ids
}

// A regex cannot follow the nesting to every id in every group, so this reads each line as the record it is.
const RAW_SCOPE_ID = { test: body => body.split('\n').some(line => line.startsWith('{') && scopeIdsIn(JSON.parse(line)).some(id => !/^scope_fixture_\d+$/.test(id))) }

/** What must not survive in a fixture, as [what it is, pattern] pairs; `home` is the home directory of the machine that recorded. */
export const leakPatterns = home => [
  ['the home directory', new RegExp(escaped(home), 'i')],
  ...(WIRE_WORD_ACCOUNT_NAMES.has(basename(home).toLowerCase()) ? [] : [['the account name', new RegExp(`\\b${escaped(basename(home))}\\b`, 'i')]]),
  ['a path under /Users or /home that is not the fixture home', /\/(?:Users|home)\/(?!fixture\b)[^\s"/]+/],
  ['the recording directory', /sdkfx|\/private\/tmp/],
  ['an email address', /[\w.+-]+@[\w-]+\.[\w.-]+/],
  ['an API key or token', /sk-ant-[\w-]+|Bearer\s+\S+|oauth\S*token/i],
  ['an organization or account id', /\b(?:org|acct|user)_[0-9a-zA-Z]{8,}|organization_?id|account_?uuid/i],
  ['a uuid that is not a placeholder', /\b(?!00000000-0000-4000-8000-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['a prefixed id that is not a placeholder', /\b(?:toolu|msg|req)_(?!fixture_)[A-Za-z0-9]{16,}\b/],
  ['a timestamp that is not the fixture time', /\b(?!2000-01-01T00:00:00\.000Z)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/],
  ['an epoch time that is not the fixture time', NOT_FIXTURE_EPOCH],
  ['a usage-scope id that is not a placeholder', RAW_SCOPE_ID],
]

const main = (rawDir, outDir, recordedCwd) => {
  if (rawDir === undefined || outDir === undefined || recordedCwd === undefined) {
    throw new Error('usage: sanitize-sdk-stream.mjs <rawDir> <outDir> <cwd the recorder used>')
  }
  const home = homedir()
  const realCwd = realpathSync(recordedCwd)
  const paths = [
    [realCwd, FIXTURE_CWD],
    [recordedCwd, FIXTURE_CWD],
    [realCwd.replaceAll('/', '-'), FIXTURE_CWD.replaceAll('/', '-')],
    [home, FIXTURE_HOME],
  ]
  const patterns = leakPatterns(home)

  const outputs = []
  const leaks = []
  for (const file of readdirSync(rawDir).filter(name => name.endsWith('.raw.jsonl')).sort()) {
    const scenario = file.replace(/\.raw\.jsonl$/, '')
    const sanitize = sanitizerFor(paths)
    const entries = readFileSync(join(rawDir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const init = entries.find(entry => entry.kind === 'sdk' && entry.message.subtype === 'init')
    if (init === undefined) throw new Error(`${scenario}: no system init message was recorded`)
    if (init.message.claude_code_version !== SDK_PACKAGE.claudeCodeVersion) {
      throw new Error(`${scenario}: recorded with CLI ${String(init.message.claude_code_version)}, but SDK ${SDK_PACKAGE.version} bundles ${SDK_PACKAGE.claudeCodeVersion}`)
    }
    const header = { kind: 'recording', scenario, sdk: SDK_PACKAGE.version, cli: SDK_PACKAGE.claudeCodeVersion }
    const lines = [header, ...entries.map(entry => fixtureLine(entry, sanitize)).filter(line => line !== undefined)]
    const body = `${lines.map(line => JSON.stringify(line)).join('\n')}\n`
    for (const [what, pattern] of patterns) {
      if (pattern.test(body)) leaks.push(`${scenario}: output still holds ${what}`)
    }
    outputs.push({ scenario, body, lineCount: lines.length })
  }

  if (leaks.length > 0) {
    process.stderr.write(`${leaks.join('\n')}\nnothing was written\n`)
    process.exitCode = 1
    return
  }
  mkdirSync(outDir, { recursive: true })
  for (const { scenario, body, lineCount } of outputs) {
    writeFileSync(join(outDir, `${scenario}.jsonl`), body)
    process.stdout.write(`${scenario}: ${lineCount} lines, ${body.length} bytes\n`)
  }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(...process.argv.slice(2))
}
