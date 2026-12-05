
import type { Context } from '@deepseek-ai/cordis'
import { ClaudeBridgeAdapter } from './adapter.ts'
import type { BridgeConfig } from './config.ts'
import type { ImageAttachments } from './images.ts'

export const name = 'claude-bridge'
export const inject = ['llm']

export type { BridgeConfig } from './config.ts'
export { ClaudeBridgeAdapter } from './adapter.ts'

export const PROVIDER = 'claude-bridge'

export function apply(ctx: Context, config: BridgeConfig = {}): void {
  const adapter = new ClaudeBridgeAdapter(
    config,
    line => ctx.logger.info('%s', line),
    () => ctx.get('attachments') as ImageAttachments | undefined,
  )
  ctx.effect(() => {
    const registration = ctx.llm.registerAdapter([PROVIDER], adapter)
    return () => {
      registration()
      void adapter.dispose()
    }
  })
}

export default apply
