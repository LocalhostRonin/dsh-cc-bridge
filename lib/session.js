const ended = () => ({
    content: [{ type: 'text', text: 'the harness ended this call' }],
    isError: true,
});
const INTERRUPT_TIMEOUT_MS = 5_000;
const withTimeout = async (work, ms) => {
    let timer;
    const expiry = new Promise(resolve => {
        timer = setTimeout(resolve, ms);
        timer.unref();
    });
    try {
        await Promise.race([work.catch(() => { }), expiry]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
};
export class UserInput {
    queued = [];
    waiting;
    ended = false;
    write(message) {
        if (this.ended)
            return;
        if (this.waiting === undefined) {
            this.queued.push(message);
            return;
        }
        const wake = this.waiting;
        this.waiting = undefined;
        wake({ value: message, done: false });
    }
    end() {
        this.ended = true;
        this.queued.length = 0;
        const wake = this.waiting;
        this.waiting = undefined;
        wake?.({ value: undefined, done: true });
    }
    [Symbol.asyncIterator]() {
        return {
            next: () => {
                const message = this.queued.shift();
                if (message !== undefined)
                    return Promise.resolve({ value: message, done: false });
                if (this.ended)
                    return Promise.resolve({ value: undefined, done: true });
                return new Promise(resolve => { this.waiting = resolve; });
            },
            return: () => {
                this.end();
                return Promise.resolve({ value: undefined, done: true });
            },
        };
    }
}
export class Reading {
    iterator;
    wake;
    constructor(iterator) {
        this.iterator = iterator;
    }
    wait(pull) {
        return new Promise((resolve, reject) => {
            this.wake = () => resolve(undefined);
            void pull.then(resolve, reject);
        });
    }
    supersede() {
        this.wake?.();
    }
}
export class Round {
    usage;
    index;
    kind;
    call;
    parts = [];
    sawToolCall = false;
    announced = [];
    surfaced = [];
    surface(chunk) {
        this.surfaced.push(chunk);
        return chunk;
    }
    closeBlock() {
        this.parts.length = 0;
        this.index = undefined;
        this.kind = undefined;
        this.call = undefined;
    }
    restart() {
        this.closeBlock();
        this.surfaced = [];
    }
    clear() {
        this.usage = undefined;
        this.sawToolCall = false;
        this.announced = [];
        this.restart();
    }
}
export class BridgeSession {
    state = { kind: 'open' };
    gone = false;
    watched;
    reading;
    pull;
    waiting = new Map();
    delivered = new Map();
    outstanding = new Set();
    taken = new Set();
    answered = new Set();
    input = new UserInput();
    round = new Round();
    iterator;
    interrupt;
    abort;
    toolNames = sdkName => sdkName;
    noteAnswered(ids) {
        for (const id of ids)
            this.answered.add(id);
    }
    awaitResult(toolUseId) {
        if (this.state.kind === 'closed')
            return Promise.resolve(ended());
        this.taken.add(toolUseId);
        this.outstanding.add(toolUseId);
        const early = this.delivered.get(toolUseId);
        if (early !== undefined) {
            this.delivered.delete(toolUseId);
            this.outstanding.delete(toolUseId);
            return Promise.resolve(early);
        }
        return new Promise(resolve => { this.waiting.set(toolUseId, resolve); });
    }
    deliver(toolUseId, result) {
        const waiter = this.waiting.get(toolUseId);
        this.outstanding.delete(toolUseId);
        if (waiter === undefined) {
            this.delivered.set(toolUseId, result);
            return false;
        }
        this.waiting.delete(toolUseId);
        waiter(result);
        return true;
    }
    startReading() {
        if (this.iterator === undefined)
            return undefined;
        this.watched = undefined;
        this.reading?.supersede();
        this.reading = new Reading(this.iterator);
        return this.reading;
    }
    holds(reading) {
        return this.reading === reading;
    }
    async read(reading) {
        if (!this.holds(reading) || this.state.kind === 'closed')
            return undefined;
        this.pull ??= reading.iterator.next();
        return reading.wait(this.pull);
    }
    accept(reading) {
        if (!this.holds(reading))
            return false;
        this.pull = undefined;
        return true;
    }
    get alive() {
        return !this.gone && this.state.kind === 'open';
    }
    watchParked(readerSkips) {
        if (this.iterator === undefined)
            return;
        const watch = this.iterator.next();
        this.pull = watch;
        this.watched = watch;
        const exited = () => { if (this.watched === watch)
            this.gone = true; };
        watch.then(step => {
            if (step.done === true)
                exited();
            else if (this.watched === watch && readerSkips(step.value))
                this.watchParked(readerSkips);
        }, exited);
    }
    kill() {
        this.gone = true;
        this.abort?.();
    }
    watchCancel(signal, onCancel) {
        if (this.state.kind === 'closed' || signal === undefined)
            return;
        this.unwatchCancel();
        if (signal.aborted) {
            onCancel();
            return;
        }
        signal.addEventListener('abort', onCancel, { once: true });
        this.state = { kind: 'open', unwatch: () => signal.removeEventListener('abort', onCancel) };
    }
    unwatchCancel() {
        if (this.state.kind !== 'open')
            return;
        this.state.unwatch?.();
        this.state = { kind: 'open' };
    }
    async close() {
        this.unwatchCancel();
        this.state = { kind: 'closed' };
        this.input.end();
        this.reading?.supersede();
        for (const [id, waiter] of this.waiting) {
            waiter(ended());
            this.waiting.delete(id);
        }
        this.waiting.clear();
        this.delivered.clear();
        this.outstanding.clear();
        const stop = this.interrupt;
        const kill = this.abort;
        this.interrupt = undefined;
        this.abort = undefined;
        this.iterator = undefined;
        if (stop !== undefined)
            await withTimeout(stop(), INTERRUPT_TIMEOUT_MS);
        kill?.();
    }
}
export class SessionStore {
    sessions = new Map();
    newest = new Map();
    closing = new Map();
    get(key) {
        return this.sessions.get(key);
    }
    claim(key) {
        const claim = Symbol(key);
        this.newest.set(key, claim);
        return claim;
    }
    redeem(key, claim) {
        if (this.newest.get(key) !== claim)
            return false;
        this.newest.delete(key);
        return true;
    }
    open(key) {
        const session = new BridgeSession();
        this.sessions.set(key, session);
        return session;
    }
    pendingClose(key) {
        return this.closing.get(key);
    }
    async drop(key, session) {
        const held = this.sessions.get(key);
        const target = session ?? held;
        if (target === undefined)
            return;
        if (held !== target) {
            await target.close();
            return;
        }
        this.sessions.delete(key);
        const ending = target.close();
        this.closing.set(key, ending);
        try {
            await ending;
        }
        finally {
            if (this.closing.get(key) === ending)
                this.closing.delete(key);
        }
    }
    async closeAll() {
        this.newest.clear();
        await Promise.all([...this.sessions.keys()].map(key => this.drop(key)));
    }
}
//# sourceMappingURL=session.js.map