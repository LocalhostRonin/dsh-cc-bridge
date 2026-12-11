#!/usr/bin/env node
/**
 * Runs the live-compat main in its own process against a fake dsh, so a test can interrupt it, and see what a run leaves
 * behind. The install of dsh is the one thing replaced: HARNESS_INSTALL_FAILS=1 makes it fail, as a registry that is down does,
 * and HARNESS_INSTALL_STALLS=1 makes it a child process (with the sandbox in its command line) that only the abort signal ends.
 * HARNESS_EXIT_LIMIT_MS shortens how long the run waits for dsh to leave once its input is closed (15 s without it).
 * HARNESS_PS_LIMIT_MS sets how long a read of the process table may go unanswered before the run gives up on it (3 s without it), for a test that holds a read open.
 * HARNESS_HOLDS_TEARDOWN=1 stops teardown half way, once dsh and the sandbox are gone and before the run directory is removed, and says so
 * with a file named `teardown-held` in the temp directory: only a signal ends the run for the next minute, and a second one ends it at once.
 */

import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { main } from '../../scripts/live-compat/main.ts'

const run = promisify(execFile)

const FAKE_DSH = join(import.meta.dirname, 'fake-dsh.mjs')

const installer = {
  installDsh: async (sandbox, _version, signal) => {
    if (process.env.HARNESS_INSTALL_FAILS === '1') throw new Error('npm install of @deepseek-ai/dsh failed: the registry is down')
    if (process.env.HARNESS_INSTALL_STALLS === '1') {
      writeFileSync(join(sandbox.root, 'installing'), '')
      await run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', join(sandbox.root, 'install')], { signal })
    }
    mkdirSync(join(sandbox.dshRoot, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(sandbox.dshBin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_DSH}" "$@"\n`)
    chmodSync(sandbox.dshBin, 0o755)
    for (const name of ['dsh-llm', 'cordis']) {
      const dir = join(sandbox.dshRoot, 'node_modules', '@deepseek-ai', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.0.0-fake' }))
    }
  },
}

const limit = process.env.HARNESS_EXIT_LIMIT_MS
const psLimit = process.env.HARNESS_PS_LIMIT_MS

const HELD_FOR_MS = 60_000

// The timer is what keeps the process alive: with nothing else pending, Node would end it, unsettled, before the test's signal arrived
const holdTeardown = async () => {
  writeFileSync(join(tmpdir(), 'teardown-held'), '')
  await new Promise(resolve => setTimeout(resolve, HELD_FOR_MS))
}

process.exit(await main(process.argv.slice(2), installer, {
  ...(limit === undefined ? {} : { exitLimitMs: Number(limit) }),
  ...(psLimit === undefined ? {} : { psLimitMs: Number(psLimit) }),
  ...(process.env.HARNESS_HOLDS_TEARDOWN === '1' ? { holdTeardown } : {}),
}))
