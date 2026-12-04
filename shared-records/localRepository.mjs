import { GatewayError } from './core.mjs';

// This adapter has no Firebase dependency and cannot connect to production.
export function createLocalRepository({ seed = [], persist = async () => {} } = {}) {
    let state = { records: Object.fromEntries(seed), receipts: {}, history: {} };
    let queue = Promise.resolve();
    const copy = value => value === undefined ? null : structuredClone(value);
    return {
        restore(snapshot) {
            if (!snapshot?.records || !snapshot?.receipts || !snapshot?.history) throw new Error('Local snapshot is invalid');
            state = structuredClone(snapshot);
        },
        authorize(principal, scope, action) {
            if (!principal?.id || !principal.offices?.includes(scope.officeId) || (action === 'write' && principal.readOnly)) throw new GatewayError('permission-denied', 'この事業所の保存権限がありません。');
        },
        async read(key) { await queue; return copy(state.records[key]); },
        async snapshot() { await queue; return copy(state); },
        atomic(work) {
            const execute = queue.then(async () => {
                const staged = copy(state);
                const result = await work({ record: async key => copy(staged.records[key]), receipt: async key => copy(staged.receipts[key]),
                    write: async (key, record) => { staged.records[key] = copy(record); },
                    remember: async (key, receipt) => { staged.receipts[key] = copy(receipt); },
                    history: async (key, event) => { (staged.history[key] ||= []).push(copy(event)); } });
                // A failed history/disk save leaves the previous state intact.
                await persist(copy(staged));
                state = staged;
                return result;
            });
            queue = execute.catch(() => {});
            return execute;
        }
    };
}
