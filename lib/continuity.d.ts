import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import type { Part } from './images.ts';
import type { BridgeSession } from './session.ts';
import type { McpResult } from './tools.ts';
export interface UserEntry {
    readonly role: 'user';
    readonly parts: readonly Part[];
}
export interface AssistantEntry {
    readonly role: 'assistant';
    readonly parts: readonly Part[];
}
export interface ToolEntry {
    readonly role: 'tool';
    readonly parts: readonly Part[];
    readonly id: string;
    readonly result: McpResult;
}
export type Entry = UserEntry | AssistantEntry | ToolEntry;
export interface Seen {
    readonly role: Entry['role'];
    readonly digest: string;
}
declare const FINGERPRINT_FIELDS: readonly ["model", "effort", "cwd", "instructions", "system", "tools"];
export type Fingerprint = Readonly<Record<(typeof FINGERPRINT_FIELDS)[number], string>>;
export interface FingerprintInput {
    readonly model: string;
    readonly effort: string | undefined;
    readonly cwd: string;
    readonly instructions: readonly string[];
    readonly system: string | undefined;
    readonly tools: readonly ToolSchema[];
}
export type RecordState = {
    readonly kind: 'running';
} | {
    readonly kind: 'idle';
} | {
    readonly kind: 'parked';
    readonly calls: readonly string[];
} | {
    readonly kind: 'rewound';
    readonly at: string;
    readonly cliSession: string;
};
export interface Anchor {
    readonly at: string;
    readonly seen: number;
}
export interface SessionRecord {
    readonly fingerprint: Fingerprint;
    readonly query: BridgeSession;
    cliSession: string | undefined;
    readonly seen: Seen[];
    state: RecordState;
    sentCalls: readonly string[];
    readonly awaitAck: Map<string, readonly Entry[]>;
    reply: string | undefined;
    anchor: Anchor | undefined;
}
export type FreshReason = 'no-record' | 'running' | 'query-gone' | 'answered-by-cli' | 'results-mismatch' | 'tail-empty' | 'tail-not-user' | 'no-session' | 'miss-fallback' | `fingerprint:${string}` | `chain-mismatch:${number}`;
export interface FreshPlan {
    readonly mode: 'fresh';
    readonly reason: FreshReason;
}
export interface DeliverPlan {
    readonly mode: 'deliver';
    readonly reason: 'prefix';
    readonly record: SessionRecord;
    readonly results: readonly ToolEntry[];
    readonly users: readonly UserEntry[];
}
export type ResumePlan = {
    readonly mode: 'resume';
    readonly record: SessionRecord;
    readonly cliSession: string;
} & ({
    readonly reason: 'prefix';
    readonly users: readonly UserEntry[];
} | {
    readonly reason: 'rewind';
    readonly at: string;
    readonly entries: readonly Entry[];
});
export type Plan = FreshPlan | DeliverPlan | ResumePlan;
export declare const fingerprintOf: (input: FingerprintInput) => Fingerprint;
export declare const seenOf: (entries: readonly Entry[]) => Seen[];
export declare const divergence: (seen: readonly Seen[], entries: readonly Entry[]) => number;
export declare const fresh: (reason: FreshReason) => FreshPlan;
export declare const rewound: (record: SessionRecord) => SessionRecord | undefined;
export declare const planFor: (record: SessionRecord | undefined, fingerprint: Fingerprint, entries: readonly Entry[]) => Plan;
export declare const describePlan: (plan: Plan, key: string) => string;
export declare const cleanResult: (message: unknown) => boolean;
export declare const initSession: (message: unknown) => string | undefined;
export declare const replayedUuid: (message: unknown) => string | undefined;
export declare const replyUuid: (message: unknown) => string | undefined;
export declare const answeredCalls: (message: unknown) => string[];
export declare const isResumeMiss: (message: unknown) => boolean;
export declare class ResumeMiss extends Error {
    constructor();
}
export {};
//# sourceMappingURL=continuity.d.ts.map