import assert from 'node:assert/strict';
import {createClinicalRuntime} from './clinicalRuntime.mjs';
export const scope = { officeId: 'office', childId: 'child', date: '2026-12-01' };
export const key = 'office~child~2026-12-01';
export const canonicalPath = `communicationRecords/${key}`;
export const initial = { scope, officeId: 'office', childId: 'child', date: scope.date, month: '2026-12', revision: 2, fields: { body: '正本の本文', futurePlan: '保存済みの予定' } };
export const reportPath = `reports/office_${scope.date}`;

export function clinicalFixture(seed = {}, { canonical = true, app = 'diary' } = {}) {
    const data = new Map(Object.entries({ ...(canonical ? { [canonicalPath]: initial } : {}), [reportPath]: { children: [{ id: 'child', name: '架空の児童' }], results: { child: { D: '旧本文', futurePlan: '旧予定' } }, dailyTable: { child: { transportTime: '14:00', endTime: '17:00' } } }, ...seed }).map(([path, value]) => [path, structuredClone(value)]));
    const writes = [], reads = [], conflicts = [], saved = [], storageData = new Map();
    const storage = { setItem: (id, value) => storageData.set(id, value), getItem: id => storageData.get(id) || null, removeItem: id => storageData.delete(id), get length() { return storageData.size; }, key: index => [...storageData.keys()][index] };
    const ref = path => ({ path, id: path.split('/').at(-1), type: 'document', parent: { path: path.split('/').slice(0, -1).join('/'), id: path.split('/').at(-2) } });
    const snapshot = (reference, source = data) => ({ ref: reference, id: reference.id, exists: () => source.has(reference.path), data: () => structuredClone(source.get(reference.path)), metadata: { hasPendingWrites: false } });
    const getPath = (value, path) => path.split('.').reduce((current, field) => current?.[field], value);
    const setPath = (target, path, value) => { const parts = path.split('.'); let node = target; for (const name of parts.slice(0, -1)) node = node[name] ||= {}; if (value?.__delete) delete node[parts.at(-1)]; else node[parts.at(-1)] = structuredClone(value); };
    const merge = (target, patch) => { for (const [name, value] of Object.entries(patch)) { if (value && typeof value === 'object' && !Array.isArray(value) && !value.__delete) merge(target[name] ||= {}, value); else setPath(target, name, value); } return target; };
    let queue = Promise.resolve();
    const sdk = {
        doc: (parent, ...parts) => ref([parent?.path, ...parts].filter(Boolean).join('/')),
        collection: (parent, ...parts) => ({ path: [parent?.path, ...parts].filter(Boolean).join('/'), type: 'collection' }),
        where: (field, op, value) => ({ field, op, value }), query: (collection, ...constraints) => ({ ...collection, constraints }),
        serverTimestamp: () => 'server-time',
        getDocFromServer: async reference => { reads.push(reference.path); return snapshot(reference); },
        getDocsFromServer: async query => {
            reads.push(query.path);
            const docs = [...data.keys()].filter(path => path.startsWith(query.path + '/') && path.split('/').length === query.path.split('/').length + 1).filter(path => (query.constraints || []).every(c => c.op !== '==' || getPath(data.get(path), c.field) === c.value)).map(path => snapshot(ref(path)));
            return { docs, forEach: callback => docs.forEach(callback), size: docs.length, empty: !docs.length };
        },
        runTransaction(_db, callback) {
            const work = queue.then(async () => {
                const staged = new Map([...data].map(([path, value]) => [path, structuredClone(value)])), stagedWrites = [];
                let wrote = false;
                const tx = {
                    get: async reference => { assert.equal(wrote, false, 'all transaction reads must finish before writes'); reads.push(reference.path); return snapshot(reference, staged); },
                    set(reference, patch, options) { wrote = true; staged.set(reference.path, options?.merge ? merge(staged.get(reference.path) || {}, patch) : structuredClone(patch)); stagedWrites.push(reference.path); return tx; },
                    update(reference, patch, value) { wrote = true; if (!staged.has(reference.path)) throw new Error('missing document'); const next = staged.get(reference.path); if (patch?.parts) setPath(next, patch.parts.join('.'), value); else for (const [name, item] of Object.entries(patch)) setPath(next, name, item); stagedWrites.push(reference.path); return tx; },
                    delete(reference) { wrote = true; staged.delete(reference.path); stagedWrites.push(reference.path); return tx; }
                };
                const result = await callback(tx); data.clear(); for (const [path, value] of staged) data.set(path, value); writes.push(...stagedWrites); return result;
            });
            queue = work.catch(() => {}); return work;
        }
    };
    const auth = { currentUser: { uid: 'staff' } };
    const runtime = createClinicalRuntime(sdk, { db: {}, auth, app, storage, onConflict: conflict => conflicts.push(conflict), onSaved: value => saved.push(value) });
    return { runtime, sdk, data, writes, reads, conflicts, saved, storageData, storage, auth, ref };
}
