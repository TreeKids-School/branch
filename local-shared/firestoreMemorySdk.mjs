// SDK-shaped, offline-only storage for running the real diary save/read paths.
// No Firebase SDK, credentials or network client is imported here.
export const firestore = { app: { options: { projectId: 'local-fictional-only' } } };
export const auth = { currentUser: { uid: 'local-diary-staff', email: 'local@example.invalid' } };
const storageKey = 'clinical-local-database-v1';
const watchers = new Set();
let queue = Promise.resolve(), transient;
const channel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('clinical-local-database-v1') : null;
const scope = { officeId: 'demo-office', childId: 'demo-child', date: '2026-12-01' };
const child = { id: scope.childId, name: 'テスト児童A', lastName: 'テスト', firstName: '児童A', officeId: scope.officeId };
function seed() {
    const record = { scope, ...scope, month: '2026-12', revision: 1, fields: { body: '12月1日は計算プリントに取り組みました。', futurePlan: '' } };
    return {
        'offices/demo-office': { name: '共通保存のローカル検証事業所' },
        'children/demo-child': child,
        'children/demo-child-b': { id: 'demo-child-b', name: 'テスト児童B', lastName: 'テスト', firstName: '児童B', officeId: 'demo-office' },
        'staff/local-diary-staff': { name: '検証職員', email: auth.currentUser.email, officeId: 'demo-office', role: '管理者', iconColor: '#16a34a' },
        'meta/tag_settings': { tags: ['【学習】', '【ツリープリント】', '【ツリー式学習】', '【自由時間】', '【備考】', '【共有】'] },
        'meta/ok_words': { words: [] }, 'meta/reports_index_demo-office': { dates: ['2026-12-01', '2026-12-02'] },
        'reports/demo-office_2026-12-01': { children: [child], messages: { 'demo-child': [{ id: 'memo-a', text: '計算プリントに取り組みました。', tag: '【学習】' }] }, results: { 'demo-child': { D: '旧保存先に残っている別の通信本文', futurePlan: '' } }, dailyTable: { 'demo-child': { transportTime: '14:30', endTime: '17:00' } }, globalLog: {} },
        'reports/demo-office_2026-12-02': { children: [child], results: {}, messages: {}, dailyTable: {} },
        'children/demo-child/app_categories/書類管理/tree_communications/2026-12-01': { officeId: 'demo-office', tree_comm_text: '旧共有先の本文。正本へ自動コピーしません。' },
        'communicationRecords/demo-office~demo-child~2026-12-01': record,
        'offices/demo-office/monthly_staff_assignments/2026-12': { assignments: { 'demo-child': 'local-diary-staff' } },
        'offices/demo-office/document_task_index/demo-child_2026-12': { officeId: 'demo-office', childId: 'demo-child', staffId: 'local-diary-staff', childName: child.name, adoptedDates: ['2026-12-01'], pendingDates: ['2026-12-01'] },
        'staff/local-diary-staff/tasks/document_future_plan_demo-office_demo-child_2026-12-01': { ...scope, staffId: 'local-diary-staff', planMonth: '2026-12', sourceApp: 'document_management', type: 'future_plan_required', status: 'pending', title: 'テスト児童Aの今後の予定を入力' }
    };
}
const copy = value => value === undefined ? undefined : structuredClone(value);
const readState = () => {
    if (typeof localStorage !== 'undefined') { const value = localStorage.getItem(storageKey); return value ? JSON.parse(value) : seed(); }
    return copy(transient || seed());
};
const publish = () => { for (const callback of watchers) callback(); };
channel?.addEventListener('message', publish);
function persist(state) { if (typeof localStorage !== 'undefined') localStorage.setItem(storageKey, JSON.stringify(state)); else transient = copy(state); publish(); channel?.postMessage('changed'); }
export function inspectLocalDatabase() { return copy(readState()); }
const pathOf = (parent, parts) => [parent?.path, ...parts].filter(Boolean).join('/').replace(/\/+/g, '/');
export function doc(parent, ...parts) {
    const path = pathOf(parent, parts.length ? parts : [crypto.randomUUID()]);
    return { path, id: path.split('/').at(-1), type: 'document', parent: { path: path.split('/').slice(0, -1).join('/'), id: path.split('/').at(-2) } };
}
export const collection = (parent, ...parts) => { const path = pathOf(parent, parts); return { path, id: path.split('/').at(-1), type: 'collection' }; };
export const query = (reference, ...constraints) => ({ ...reference, type: 'query', constraints: [...(reference.constraints || []), ...constraints] });
export const where = (field, op, value) => ({ kind: 'where', field, op, value });
export const orderBy = (field, direction = 'asc') => ({ kind: 'orderBy', field, direction });
export const limit = count => ({ kind: 'limit', count });
export const startAfter = value => ({ kind: 'startAfter', value: value?.id || value });
export const documentId = () => '__name__';
export class FieldPath { constructor(...parts) { this._internalPath = { segments: parts }; } }
export const deleteField = () => ({ __localDelete: true });
export const serverTimestamp = () => ({ __localTimestamp: true });
export const arrayUnion = (...items) => ({ __localUnion: items });
export class Timestamp { constructor(seconds, nanoseconds = 0) { this.seconds = seconds; this.nanoseconds = nanoseconds; } toMillis() { return this.seconds * 1000 + this.nanoseconds / 1e6; } toDate() { return new Date(this.toMillis()); } static fromDate(date) { return new Timestamp(date.getTime() / 1000); } static now() { return Timestamp.fromDate(new Date()); } }
const getPath = (value, path) => path.split('.').reduce((current, key) => current?.[key], value);
function setPath(data, path, value) {
    const parts = path.split('.'); let node = data;
    for (const key of parts.slice(0, -1)) node = node[key] ||= {};
    const key = parts.at(-1);
    if (value?.__localDelete) delete node[key];
    else if (value?.__localTimestamp) node[key] = new Date().toISOString();
    else if (value?.__localUnion) node[key] = [...(node[key] || []), ...value.__localUnion.filter(item => !(node[key] || []).some(previous => JSON.stringify(previous) === JSON.stringify(item)))];
    else node[key] = copy(value);
}
function merge(data, patch) {
    for (const [key, value] of Object.entries(patch)) {
        if (value && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).some(name => name.startsWith('__local'))) merge(data[key] ||= {}, value);
        else setPath(data, key, value);
    }
    return data;
}
const snapshot = (reference, state) => ({ id: reference.id, ref: reference, exists: () => Object.hasOwn(state, reference.path), data: () => copy(state[reference.path]), metadata: { hasPendingWrites: false } });
export const getDocFromServer = async reference => snapshot(reference, readState());
export const getDoc = getDocFromServer;
function querySnapshot(reference, state) {
    let paths = Object.keys(state).filter(path => path.startsWith(reference.path + '/') && path.split('/').length === reference.path.split('/').length + 1);
    const field = (path, key) => key === '__name__' ? path.split('/').at(-1) : getPath(state[path], key);
    for (const c of reference.constraints || []) if (c.kind === 'where') paths = paths.filter(path => {
        const value = field(path, c.field);
        if (c.op === '==') return value === c.value;
        if (c.op === '>=') return value >= c.value;
        if (c.op === '<=') return value <= c.value;
        if (c.op === '>') return value > c.value;
        if (c.op === '<') return value < c.value;
        if (c.op === 'array-contains') return value?.includes(c.value);
        throw new Error(`ローカルSDK未対応の条件：${c.op}`);
    });
    const order = reference.constraints?.find(c => c.kind === 'orderBy') || { field: '__name__', direction: 'asc' };
    paths.sort((a, b) => String(field(a, order.field) ?? '').localeCompare(String(field(b, order.field) ?? '')) * (order.direction === 'desc' ? -1 : 1));
    const after = reference.constraints?.find(c => c.kind === 'startAfter'); if (after) paths = paths.filter(path => order.direction === 'desc' ? path.split('/').at(-1) < after.value : path.split('/').at(-1) > after.value);
    const bound = reference.constraints?.find(c => c.kind === 'limit'); if (bound) paths = paths.slice(0, bound.count);
    const docs = paths.map(path => snapshot(doc({}, path), state));
    return { docs, size: docs.length, empty: !docs.length, forEach: callback => docs.forEach(callback) };
}
export const getDocsFromServer = async reference => querySnapshot(reference, readState());
export const getDocs = getDocsFromServer;
export function onSnapshot(reference, receive, failed) {
    let alive = true;
    const send = () => { if (!alive) return; try { const state = readState(); receive(reference.type === 'document' ? snapshot(reference, state) : querySnapshot(reference, state)); } catch (error) { failed?.(error); } };
    watchers.add(send); queueMicrotask(send); return () => { alive = false; watchers.delete(send); };
}
export function runTransaction(_db, callback) {
    const execute = async () => {
        const state = readState(); let wrote = false;
        const tx = {
            get: async ref => { if (wrote) throw new Error('トランザクションの取得は保存前に完了してください。'); return snapshot(ref, state); },
            set(ref, patch, options) { wrote = true; state[ref.path] = options?.merge || options?.mergeFields ? merge(state[ref.path] || {}, patch) : merge({}, patch); return tx; },
            update(ref, patch, ...args) { wrote = true; if (!state[ref.path]) throw new Error('更新先がありません。'); if (args.length) setPath(state[ref.path], patch._internalPath.segments.join('.'), args[0]); else for (const [path, value] of Object.entries(patch)) setPath(state[ref.path], path, value); return tx; },
            delete(ref) { wrote = true; delete state[ref.path]; return tx; }
        };
        const result = await callback(tx); if (wrote) persist(state); return result;
    };
    const locked = () => typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request(storageKey, execute) : execute();
    const work = queue.then(locked); queue = work.catch(() => {}); return work;
}
export const setDoc = (ref, data, options) => runTransaction(firestore, tx => tx.set(ref, data, options));
export const updateDoc = (ref, data, ...args) => runTransaction(firestore, tx => tx.update(ref, data, ...args));
export const deleteDoc = ref => runTransaction(firestore, tx => tx.delete(ref));
export const addDoc = async (reference, data) => { const ref = doc(reference); await setDoc(ref, data); return ref; };
export const writeBatch = () => { const operations = []; return { set: (...args) => operations.push(['set', args]), update: (...args) => operations.push(['update', args]), delete: (...args) => operations.push(['delete', args]), commit: () => runTransaction(firestore, tx => { for (const [method, args] of operations) tx[method](...args); }) }; };
export const onAuthStateChanged = (_auth, callback) => { let active = true; queueMicrotask(() => { if (active) callback(auth.currentUser); }); return () => { active = false; }; };
export const signOut = async () => { throw new Error('ローカル検証では認証の変更を行いません。'); };
export const signInWithEmailAndPassword = signOut, createUserWithEmailAndPassword = signOut;
