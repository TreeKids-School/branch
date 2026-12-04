import { createDiaryStore } from '../shared-records/diaryStore.mjs';
import { localTransport } from '../shared-records/client.mjs';
import { GatewayError } from '../shared-records/core.mjs';
import { createStaffTaskStore } from '../branch/src/utils/staffTasks.js';

export const demoUser = { uid: 'local-diary-staff', email: 'local@example.invalid' };
const office = { id: 'demo-office', name: 'ローカル検証事業所' };
const children = [{ id: 'demo-child', name: 'テスト児童A', lastName: 'テスト', firstName: '児童A', officeId: office.id }, { id: 'demo-child-b', name: 'テスト児童B', lastName: 'テスト', firstName: '児童B', officeId: office.id }];
const metadataListeners = new Map();
const key = (date, officeId) => `shared-local-report-v1:${officeId}:${date}`;
const read = (date, officeId) => JSON.parse(localStorage.getItem(key(date, officeId)) || 'null') || { children, messages: {}, dailyTable: {}, globalLog: {}, summaryC: '' };
const write = (date, officeId, value) => {
    localStorage.setItem(key(date, officeId), JSON.stringify(value));
    for (const callback of metadataListeners.get(key(date, officeId)) || []) callback();
};
const metadata = {
    watch(date, officeId, callback) {
        const id = key(date, officeId); if (!metadataListeners.has(id)) metadataListeners.set(id, new Set());
        metadataListeners.get(id).add(callback); return () => metadataListeners.get(id)?.delete(callback);
    },
    async call(p) {
        switch (p.action) {
            case 'getMasterChildren': return children;
            case 'getOffices': return [office];
            case 'getStaffNames': case 'getStaffList': return [{ id: demoUser.uid, email: demoUser.email, name: 'ローカル検証職員', officeId: office.id, role: '管理者' }];
            case 'getReport': return read(p.date, p.officeId);
            case 'getAttendance': return {};
            case 'getChangeLogs': return read(p.date, p.officeId).changeLogs || [];
            case 'getReportIndex': return ['2026-12-01', '2026-12-02'];
            case 'saveReport': write(p.date, p.officeId, { ...read(p.date, p.officeId), ...p.data }); return { status: 'OK' };
            case 'saveChangeLogs': {
                const report = read(p.date, p.officeId); report.changeLogs = [...(report.changeLogs || []), ...p.logs]; write(p.date, p.officeId, report); return { status: 'OK' };
            }
            case 'updateDailyReportChildData': {
                const report = read(p.date, p.officeId);
                if (p.tableRow) report.dailyTable[p.childId] = { ...report.dailyTable[p.childId], ...p.tableRow };
                if (p.messagesList) report.messages[p.childId] = p.messagesList;
                write(p.date, p.officeId, report); return { status: 'OK' };
            }
            default: throw new GatewayError('unsupported-local-operation', `この機能はローカル検証では無効です：${p.action}`);
        }
    }
};
const windowId = sessionStorage.getItem('shared-local-full-diary-window') || crypto.randomUUID();
sessionStorage.setItem('shared-local-full-diary-window', windowId);
export const diaryStore = createDiaryStore({ transport: localTransport({ app: 'diary' }), metadata, storage: localStorage, storageKey: windowId });
export const localStorageCall = payload => diaryStore.call(payload);
const snapshot = value => ({ exists: () => value !== null, data: () => structuredClone(value), metadata: { hasPendingWrites: false } });
export function subscribeLocalDocument(ref, receive, failed) {
    const [collection, id] = ref.parts;
    if (collection === 'reports') {
        const match = id.match(/^(demo-office)_(\d{4}-\d{2}-\d{2})$/);
        if (!match) { queueMicrotask(() => failed?.(new Error('ローカル以外の事業所は使用できません。'))); return () => {}; }
        return diaryStore.watchReport(match[2], match[1], value => receive(snapshot(value)), failed);
    }
    const data = collection === 'meta' && id === 'tag_settings' ? { tags: ['【学習】', '【ツリープリント】', '【ツリー式学習】', '【自由時間】', '【備考】', '【共有】'] } : collection === 'meta' && id === 'ok_words' ? { words: [] } : null;
    let alive = true; queueMicrotask(() => { if (alive) receive(snapshot(data)); });
    return () => { alive = false; };
}
// This harness tests canonical optimistic concurrency, not the old Firestore
// lease implementation. It cannot acquire a real project lock.
export const localEditorLocks = { acquire: async () => ({ status: 'acquired' }), release: async () => {} };
export const localTaskStore = createStaffTaskStore({ readStaffTasks: async (staffId, month) => ['01', '04'].map(day => ({ id: `fixture-future-${day}`, data: { staffId, childId: 'demo-child', childName: 'テスト児童A', officeId: office.id, date: `${month}-${day}`, planMonth: month, type: 'future_plan_required', status: 'pending', title: `テスト児童Aの${day}日の今後の予定を入力` } })) });
export const communicationDrafts = { namespace: `shared-full-diary:${windowId}`, trackDraft: (...args) => diaryStore.trackDraft(...args), initialDraft: (childId, context) => ({ scope: JSON.stringify([context.date, context.officeId, childId]), futurePlan: diaryStore.draft(childId, context).futurePlan || '' }) };
