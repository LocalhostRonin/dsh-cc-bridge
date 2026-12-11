/**
 * A process group the harness owns by construction, with no process table involved. The leader is started detached, so it
 * leads a group of its own whose id is its pid, and Node holds that pid until it reaps the leader. While the leader is
 * `running` the id is the harness's, so a signal to the group reaches only its own processes. The one signal after the reap
 * is sent in the very tick the exit event arrives, to whatever the leader left behind: the id cannot be given away while a
 * member remains, and no pid wraps in a tick.
 *
 * The id is on `Life` while the leader runs and nowhere on `Group`; `runningId` reads it for the owner record and the process
 * table, and throws once the leader is reaped. `child.pid` stays a number after the reap (Node keeps it), so a type cannot stop
 * a signal to it: the harness signals only what it created and proved, and the lint rule on `process.kill` (eslint.config.mjs)
 * leaves `killGroup` below, and the sweep's proof-gated `signalGroup` in sandbox.ts, as the only places that may send one.
 */

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process'

export type Life =
  | { readonly state: 'running'; readonly pgid: number }
  | { readonly state: 'reaped'; readonly code: number | null }

export interface Group {
  readonly child: ChildProcessWithoutNullStreams
  life(): Life
  /** Ends the whole group while its leader is not reaped, and does nothing once it is. Also the hook run when the harness itself exits. */
  end(): void
  /** Settles with the leader's exit code once it is reaped and what it left in its group has been ended. */
  readonly reaped: Promise<number | null>
}

const killGroup = (pgid: number): void => {
  try {
    process.kill(-pgid, 'SIGKILL')
  } catch (error) {
    // ESRCH: nothing is left in the group. EPERM: macOS says so when all that is left are zombies no parent has reaped yet.
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'ESRCH' && code !== 'EPERM') throw error
  }
}

/**
 * Starts `command` as the leader of its own group and hands the group to `register` before returning it, with nothing
 * awaited in between: a group exists for the caller only once something holds it, and if `register` throws the group is
 * ended here and the error goes on. The hook that ends the group when the harness exits is installed first of all.
 */
export const leadGroup = (command: string, args: readonly string[], options: Omit<SpawnOptionsWithoutStdio, 'detached'>, register: (group: Group) => void): Group => {
  const child = spawn(command, args, { ...options, detached: true })
  const pgid = child.pid
  if (pgid === undefined) {
    child.once('error', () => undefined)
    throw new Error(`${command} did not start`)
  }
  let life: Life = { state: 'running', pgid }
  const end = (): void => {
    if (life.state === 'running') killGroup(life.pgid)
  }
  process.once('exit', end)
  const reaped = new Promise<number | null>(resolve => {
    child.once('exit', code => {
      end()
      life = { state: 'reaped', code }
      process.off('exit', end)
      resolve(code)
    })
  })
  const group: Group = { child, life: () => life, end, reaped }
  try {
    register(group)
  } catch (error) {
    end()
    throw error
  }
  return group
}

/** The id of the group while its leader runs, to be read (the owner record, the process table) and never signalled; throws once the leader is reaped, when the id is no longer the group's. */
export const runningId = (group: Group): number => {
  const life = group.life()
  if (life.state !== 'running') throw new Error('the group is reaped, so it has no id')
  return life.pgid
}

/** Waits for the leader to be reaped, for at most `limitMs`. */
export const reapedWithin = async (group: Group, limitMs: number): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<void>(resolve => { timer = setTimeout(resolve, limitMs) })
  await Promise.race([group.reaped, late])
  clearTimeout(timer)
}
