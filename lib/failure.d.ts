import { CONTEXT_WINDOW_EXCEEDED_CODE, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm';
declare const AUTH_CODE = "AUTH";
declare const RATE_LIMIT_CODE = "RATE_LIMIT";
declare const SERVER_CODE = "SERVER";
declare const INVALID_REQUEST_CODE = "INVALID_REQUEST";
declare const UNKNOWN_CODE = "UNKNOWN";
export interface ResultFailure {
    code: typeof QUOTA_EXCEEDED_CODE | typeof CONTEXT_WINDOW_EXCEEDED_CODE | typeof AUTH_CODE | typeof RATE_LIMIT_CODE | typeof SERVER_CODE | typeof INVALID_REQUEST_CODE | typeof UNKNOWN_CODE;
    status?: number;
    message: string;
}
export declare const isRetried: (code: string) => boolean;
export declare const errorResultOf: (message: unknown) => ResultFailure | undefined;
export {};
//# sourceMappingURL=failure.d.ts.map