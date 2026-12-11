import { CONTEXT_WINDOW_EXCEEDED_CODE, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm';
declare const AUTH_CODE = "AUTH";
declare const UNKNOWN_CODE = "UNKNOWN";
export interface ResultFailure {
    code: typeof QUOTA_EXCEEDED_CODE | typeof CONTEXT_WINDOW_EXCEEDED_CODE | typeof AUTH_CODE | typeof UNKNOWN_CODE;
    status?: number;
    message: string;
}
export declare const errorResultOf: (message: unknown) => ResultFailure | undefined;
export {};
//# sourceMappingURL=failure.d.ts.map