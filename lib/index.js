/**
 * Use a Claude subscription as a DeepSeek Harness model provider.
 *
 * @module dsh-claude-bridge
 */
import { ClaudeBridgeAdapter } from "./adapter.js";
export const name = 'claude-bridge';
export const inject = ['llm'];
export { ClaudeBridgeAdapter } from "./adapter.js";
/** The provider route this registers. Agents select it by this id. */
export const PROVIDER = 'claude-bridge';
export function apply(ctx, config = {}) {
    const adapter = new ClaudeBridgeAdapter(config);
    ctx.effect(() => {
        const registration = ctx.llm.registerAdapter([PROVIDER], adapter);
        return () => {
            registration();
            // Every parked query holds a live CLI child. Dropping the registration
            // without ending them leaves orphans behind on every reload.
            void adapter.dispose();
        };
    });
}
export default apply;
//# sourceMappingURL=index.js.map