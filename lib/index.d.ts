import type { Context } from '@deepseek-ai/cordis';
import type { BridgeConfig } from './config.ts';
export declare const name = "claude-bridge";
export declare const inject: string[];
export type { BridgeConfig } from './config.ts';
export { ClaudeBridgeAdapter } from './adapter.ts';
export declare const PROVIDER = "claude-bridge";
export declare function apply(ctx: Context, config?: BridgeConfig): void;
export default apply;
//# sourceMappingURL=index.d.ts.map