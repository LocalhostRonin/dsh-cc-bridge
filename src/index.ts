/**
 * Use a Claude subscription as a DeepSeek Harness model provider.
 *
 * @module dsh-claude-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { ClaudeBridgeAdapter } from './adapter.ts'
import type { BridgeConfig } from './config.ts'

export const name = 'claude-bridge'
export const inject = ['llm']

export type { BridgeConfig } from './config.ts'
export { ClaudeBridgeAdapter } from './adapter.ts'

/** The provider route this registers. Agents select it by this id. */
export const PROVIDER = 'claude-bridge'

export function apply(ctx: Context, config: BridgeConfig = {}): void {
  const adapter = new ClaudeBridgeAdapter(config)
  ctx.effect(() => {
    const registration = ctx.llm.registerAdapter([PROVIDER], adapter as LlmAdapter)
    return () => {
      registration()
      // Every parked query holds a live CLI child. Dropping the registration
      // without ending them leaves orphans behind on every reload.
      void adapter.dispose()
    }
  })
}

export default apply
