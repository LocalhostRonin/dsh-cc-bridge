/**
 * Use a Claude subscription as a DeepSeek Harness model provider.
 *
 * @module dsh-claude-bridge
 */
import type { Context } from '@deepseek-ai/cordis';
import type { BridgeConfig } from './config.ts';
export declare const name = "claude-bridge";
export declare const inject: string[];
export type { BridgeConfig } from './config.ts';
export { ClaudeBridgeAdapter } from './adapter.ts';
/** The provider route this registers. Agents select it by this id. */
export declare const PROVIDER = "claude-bridge";
export declare function apply(ctx: Context, config?: BridgeConfig): void;
export default apply;
//# sourceMappingURL=index.d.ts.map