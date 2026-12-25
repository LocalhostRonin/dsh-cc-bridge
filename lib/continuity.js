import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
const FINGERPRINT_FIELDS = ['model', 'effort', 'cwd', 'instructions', 'system', 'tools'];
const digestOf = (text) => createHash('sha256').update(text).digest('hex');
const entryDigest = (entry) => digestOf(JSON.stringify([
    entry.role,
    entry.parts.map(part => (typeof part === 'string' ? part : { image: part.mediaType, digest: part.digest })),
]));
export const fingerprintOf = (input) => {
    const of = (value) => digestOf(JSON.stringify(value));
    return {
        model: of(input.model),
        effort: of(input.effort ?? null),
        cwd: of(input.cwd),
        instructions: of(input.instructions),
        system: of(input.system ?? null),
        tools: of(input.tools),
    };
};
export const seenOf = (entries) => entries.map(entry => ({
    role: entry.role,
    digest: entryDigest(entry),
}));
const runEnd = (seen, from) => {
    let end = from + 1;
    if (seen[from].role !== 'tool')
        return end;
    while (end < seen.length && seen[end].role === 'tool')
        end += 1;
    return end;
};
const sameRun = (seen, entries, from, to) => to <= entries.length && isDeepStrictEqual(seen.slice(from, to).map(item => item.digest).sort(), entries.slice(from, to).map(entryDigest).sort());
export const divergence = (seen, entries) => {
    for (let at = 0; at < seen.length;) {
        const end = runEnd(seen, at);
        if (!sameRun(seen, entries, at, end))
            return at;
        at = end;
    }
    return -1;
};
const isToolEntry = (entry) => entry.role === 'tool';
const isUserEntry = (entry) => entry.role === 'user';
export const fresh = (reason) => ({ mode: 'fresh', reason });
const answersExactly = (results, calls) => {
    const ids = results.filter(isToolEntry).map(entry => entry.id);
    return ids.length === results.length && ids.length === calls.length
        && new Set(ids).size === calls.length && ids.every(id => calls.includes(id));
};
const parkedPlan = (record, calls, added) => {
    const { query } = record;
    if (!query.alive)
        return fresh('query-gone');
    if (calls.some(id => query.answered.has(id)))
        return fresh('answered-by-cli');
    const results = added.slice(0, calls.length);
    const users = added.slice(calls.length);
    if (!answersExactly(results, calls) || !users.every(isUserEntry))
        return fresh('results-mismatch');
    return { mode: 'deliver', reason: 'prefix', record, results, users };
};
const idlePlan = (record, added) => {
    if (added.length === 0)
        return fresh('tail-empty');
    if (!added.every(isUserEntry))
        return fresh('tail-not-user');
    if (record.cliSession === undefined)
        return fresh('no-session');
    return { mode: 'resume', reason: 'prefix', record, cliSession: record.cliSession, users: added };
};
export const rewound = (record) => {
    const { anchor, cliSession } = record;
    if (anchor === undefined || cliSession === undefined)
        return undefined;
    return {
        ...record,
        seen: record.seen.slice(0, anchor.seen),
        state: { kind: 'rewound', at: anchor.at, cliSession },
        sentCalls: [],
        awaitAck: new Map(),
    };
};
const rewoundPlan = (record, { at, cliSession }, added) => added.length === 0
    ? fresh('tail-empty')
    : { mode: 'resume', reason: 'rewind', record, cliSession, at, entries: added };
export const planFor = (record, fingerprint, entries) => {
    if (record === undefined)
        return fresh('no-record');
    if (record.state.kind === 'running')
        return fresh('running');
    const changed = FINGERPRINT_FIELDS.filter(field => record.fingerprint[field] !== fingerprint[field]);
    if (changed.length > 0)
        return fresh(`fingerprint:${changed.join(',')}`);
    const diverged = divergence(record.seen, entries);
    if (diverged !== -1)
        return fresh(`chain-mismatch:${diverged}`);
    const added = entries.slice(record.seen.length);
    switch (record.state.kind) {
        case 'parked': return parkedPlan(record, record.state.calls, added);
        case 'rewound': return rewoundPlan(record, record.state, added);
        case 'idle': return idlePlan(record, added);
    }
};
export const describePlan = (plan, key) => `claude-bridge session: mode=${plan.mode} reason=${plan.reason}${plan.mode === 'fresh' ? '' : ` from=${plan.record.seen.length}`} session=${key.slice(-8)}`;
const fieldsOf = (message) => typeof message === 'object' && message !== null ? message : {};
export const cleanResult = (message) => {
    const result = fieldsOf(message);
    return result['type'] === 'result' && result['subtype'] === 'success'
        && result['is_error'] === false && result['terminal_reason'] === 'completed';
};
export const initSession = (message) => {
    const init = fieldsOf(message);
    const id = init['session_id'];
    return init['type'] === 'system' && init['subtype'] === 'init' && typeof id === 'string' && id !== '' ? id : undefined;
};
export const replayedUuid = (message) => {
    const echo = fieldsOf(message);
    const uuid = echo['uuid'];
    return echo['type'] === 'user' && echo['isReplay'] === true && typeof uuid === 'string' ? uuid : undefined;
};
export const replyUuid = (message) => {
    const reply = fieldsOf(message);
    const uuid = reply['uuid'];
    return reply['type'] === 'assistant' && typeof uuid === 'string' ? uuid : undefined;
};
export const answeredCalls = (message) => {
    const user = fieldsOf(message);
    if (user['type'] !== 'user')
        return [];
    const content = fieldsOf(user['message'])['content'];
    if (!Array.isArray(content))
        return [];
    return content.flatMap((block) => {
        const { type, tool_use_id: id } = fieldsOf(block);
        return type === 'tool_result' && typeof id === 'string' ? [id] : [];
    });
};
const NOT_FOUND = /No conversation found with session ID|No message found with message\.uuid of:/;
export const isResumeMiss = (message) => {
    const result = fieldsOf(message);
    if (result['type'] !== 'result' || result['subtype'] !== 'error_during_execution' || result['is_error'] !== true)
        return false;
    const { errors } = result;
    return Array.isArray(errors) && errors.some(error => typeof error === 'string' && NOT_FOUND.test(error));
};
export class ResumeMiss extends Error {
    constructor() {
        super('the CLI has no session to resume');
        this.name = 'ResumeMiss';
    }
}
//# sourceMappingURL=continuity.js.map