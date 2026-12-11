/**
 * Runs the live-compat main (support/run-main.mjs, over a fake dsh) in its own process with its temp directory and Claude
 * config directory inside `dir`, so a test can interrupt it and look at what a run leaves behind.
 */

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RUN_PREFIX, liveProcesses } from '../../scripts/live-compat/sandbox.ts'

export const RUN_MAIN = join(import.meta.dirname, 'run-main.mjs')

const PS_PATIENCE_MS = 60_000

/** The live processes, waiting as long as a loaded machine needs for `ps`: the few seconds the harness gives its own read are not the test's to judge. */
export const tableOf = () => {
  const table = liveProcesses(PS_PATIENCE_MS)
  if (table === undefined) throw new Error('ps did not answer')
  return table
}

/** Runs `body` with a new directory under the temp directory, as the file system names it, and removes it afterwards. */
export const withTemp = async body => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'live-compat-test-')))
  try {
    return await body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** `env` is added to the environment of the run; `args` replace the default arguments (a driver check of dsh 0.2.2-rc.5). */
export const runMain = (dir, env = {}, args = ['--driver-check', '--versions', '0.2.2-rc.5']) => {
  const temp = join(dir, 'tmp')
  mkdirSync(temp, { recursive: true })
  const child = spawn(process.execPath, [RUN_MAIN, ...args, '--results-dir', join(dir, 'results')], {
    env: { ...process.env, TMPDIR: temp, CLAUDE_CONFIG_DIR: join(dir, 'claude'), ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = { out: '', err: '' }
  child.stdout.on('data', chunk => { output.out += chunk })
  child.stderr.on('data', chunk => { output.err += chunk })
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
  const leftovers = () => ({
    entries: readdirSync(temp).filter(name => name.startsWith(RUN_PREFIX) || name.endsWith('.lock')),
    processes: tableOf().filter(candidate => candidate.command.includes(temp)).map(candidate => candidate.command),
  })
  return { child, temp, output, closed, leftovers }
}
