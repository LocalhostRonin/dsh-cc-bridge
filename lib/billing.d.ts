import { QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm';
export type BillingState = 'plan' | 'warn' | 'would-bill' | 'billed' | 'exhausted';
export type BillingVerdict = {
    readonly stop: false;
} | {
    readonly stop: true;
    readonly code: typeof QUOTA_EXCEEDED_CODE;
    readonly message: string;
    readonly refusal: string;
};
export declare const classifyRateLimit: (info: unknown) => BillingState;
export declare const resetOf: (info: unknown) => number | undefined;
export declare const windowModelOf: (info: unknown) => "opus" | "sonnet" | "fable" | undefined;
export declare const formatReset: (resetMs: number) => string;
export declare const decide: (state: BillingState, allowExtraUsage: boolean, resetMs: number | undefined) => BillingVerdict;
export declare const isOutOfExtraUsage: (message: unknown) => boolean;
export declare const OUT_OF_EXTRA_USAGE_MESSAGE: string;
//# sourceMappingURL=billing.d.ts.map