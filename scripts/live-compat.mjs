/**
 * Opt-in live compatibility test: does the bridge really work, per dsh version, as one dsh conversation on one Claude Code
 * session across turns, tool rounds, parallel tool calls and a cancel?
 *
 *   BRIDGE_LIVE_COMPAT=1 npm run test:live-compat -- [--versions a,b,c] [--results-dir DIR] [--driver-check] [--write-record]
 *
 * It is not part of `npm test` or CI and refuses to run without BRIDGE_LIVE_COMPAT=1. A run makes at most ten
 * `claude-haiku-5-5` requests per dsh version on the logged-in account, in a temporary sandbox that holds its own dsh
 * install and DSH_HOME. The scenario, the rule and the checks are in scripts/live-compat/; docs/development.md says how to read the result.
 * Exit codes: 0 every check passed, 1 a check failed or the run broke, 2 refused, 3 nothing failed but a check was inconclusive.
 */

const FLAG = 'BRIDGE_LIVE_COMPAT'
const REFUSED = 2

const refusalReason = () => (process.env[FLAG] === '1'
  ? undefined
  : `this makes up to ten real claude-haiku-5-5 requests per dsh version on your Claude login. Set ${FLAG}=1 to run it: ${FLAG}=1 npm run test:live-compat`)

const run = async () => {
  const { main } = await import('./live-compat/main.ts')
  return main(process.argv.slice(2))
}

const refusal = refusalReason()
if (refusal !== undefined) {
  process.stderr.write(`live-compat refused: ${refusal}\n`)
  process.exit(REFUSED)
}
process.exit(await run())
