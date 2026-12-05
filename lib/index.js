import { ClaudeBridgeAdapter } from "./adapter.js";
export const name = 'claude-bridge';
export const inject = ['llm'];
export { ClaudeBridgeAdapter } from "./adapter.js";
export const PROVIDER = 'claude-bridge';
export function apply(ctx, config = {}) {
    const adapter = new ClaudeBridgeAdapter(config, line => ctx.logger.info('%s', line), () => ctx.get('attachments'));
    ctx.effect(() => {
        const registration = ctx.llm.registerAdapter([PROVIDER], adapter);
        return () => {
            registration();
            void adapter.dispose();
        };
    });
}
export default apply;
//# sourceMappingURL=index.js.map