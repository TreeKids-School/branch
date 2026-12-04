import { createEditorSession } from './client.mjs';
import { diaryAdapter } from './adapters.mjs';
import { GatewayError, scopeKey } from './core.mjs';

const TABLE_KEYS = ['transportTime', 'endTime', 'pickupLocation', 'notes'];
const fail = message => { throw new GatewayError('unsupported-local-operation', message); };
export function createDiaryStore({ transport, metadata, storage, storageKey = '', requestId }) {
    const sessions = new Map(), loading = new Map();
    const keyFor = (date, officeId, childId) => scopeKey({ date, officeId, childId });
    const requireSession = (date, officeId, childId) => {
        const session = sessions.get(keyFor(date, officeId, childId));
        if (!session?.view().loaded) throw new GatewayError('editor-not-ready', '編集対象の日付・児童の読込が完了していません。');
        return session;
    };
    const load = async (date, officeId, childId) => {
        const key = keyFor(date, officeId, childId);
        if (sessions.has(key)) return sessions.get(key);
        if (!loading.has(key)) loading.set(key, (async () => {
            const session = createEditorSession({ scope: { date, officeId, childId }, app: 'diary', transport, storage, storageKey, requestId });
            await session.load(); sessions.set(key, session); return session;
        })().finally(() => loading.delete(key)));
        return loading.get(key);
    };
    const project = (report, date, officeId) => {
        const value = structuredClone(report || {});
        value.results = {}; value.dailyTable ||= {};
        for (const child of value.children || []) {
            if (child.isPlaceholder) continue;
            const session = requireSession(date, officeId, child.id), base = session.view().base?.fields || {};
            value.results[child.id] = diaryAdapter(session).result();
            value.dailyTable[child.id] = { ...value.dailyTable[child.id], ...Object.fromEntries(TABLE_KEYS.map(field => [field, base[field] || ''])) };
        }
        return value;
    };
    return {
        draft(childId, { date, officeId }) { return requireSession(date, officeId, childId).view().draft; },
        trackDraft(childId, patch, { date, officeId }) {
            const session = requireSession(date, officeId, childId), draft = session.view().draft, change = {};
            if (patch.D !== undefined && patch.D !== (draft.body || '')) change.body = patch.D;
            if (patch.futurePlan !== undefined && patch.futurePlan !== (draft.futurePlan || '')) change.futurePlan = patch.futurePlan;
            if (Object.keys(change).length) session.edit(change);
        },
        async call(payload) {
            const { action, date, officeId, childId } = payload;
            if (action === 'getReport') {
                const report = await metadata.call(payload);
                await Promise.all((report?.children || []).filter(child => !child.isPlaceholder).map(child => load(date, officeId, child.id)));
                return project(report, date, officeId);
            }
            if (action === 'saveChildResultPatch') {
                const session = requireSession(date, officeId, childId);
                const result = await diaryAdapter(session).saveTree(childId, payload.patch, { date, officeId, alternatives: payload.alternatives });
                return { status: 'OK', result };
            }
            if (action === 'updateDailyReportChildData' && payload.tableRow !== undefined) {
                // The original handler carries a full row. Only its explicit
                // user operation is allowed through, never a diff of stale UI data.
                if (!payload.tablePatch) fail('変更した表の項目が指定されていません。全行の保存は止めました。');
                const patch = Object.fromEntries(Object.entries(payload.tablePatch).filter(([field]) => TABLE_KEYS.includes(field)));
                if (Object.keys(patch).length) await diaryAdapter(requireSession(date, officeId, childId)).saveTable(patch);
                const tableRow = Object.fromEntries(Object.entries(payload.tablePatch).filter(([field]) => !TABLE_KEYS.includes(field)));
                return metadata.call({ ...payload, tableRow, tablePatch: undefined });
            }
            if (action === 'saveReport') {
                if (payload.data.results || payload.data.messages) fail('通信・メモを含む月全体の保存は共通窓口では受け付けません。');
                const data = structuredClone(payload.data);
                if (data.dailyTable) for (const row of Object.values(data.dailyTable)) for (const key of TABLE_KEYS) delete row[key];
                return metadata.call({ ...payload, data });
            }
            if (action === 'saveIndividualTreeComm') {
                // This obsolete mirror call follows metadata/table writes in
                // App. It must never create another body or time copy.
                if ('tree_comm_text' in payload.data || 'future_plan' in payload.data) fail('旧共有先への本文保存は無効です。');
                return { status: 'OK', skippedLegacyMirror: true };
            }
            if (['correctAuditCommunication', 'saveDailyReport', 'deleteDailyReport'].includes(action)) fail('旧保存先を変更する機能は、このローカル検証では無効です。');
            return metadata.call(payload);
        },
        watchReport(date, officeId, receive, failed) {
            let alive = true, stops = [], watched = new Set();
            const follow = report => {
                for (const child of report.children || []) {
                    if (child.isPlaceholder || watched.has(child.id)) continue;
                    watched.add(child.id);
                    const session = requireSession(date, officeId, child.id);
                    stops.push(transport.watch(session.scope, latest => { if (alive) { session.acceptLatest(latest); publish(); } }, failed));
                }
            };
            const publish = async () => {
                try { const report = await this.call({ action: 'getReport', date, officeId }); if (alive) { follow(report); receive(report); } }
                catch (error) { if (alive) failed?.(error); }
            };
            this.call({ action: 'getReport', date, officeId }).then(report => {
                if (!alive) return;
                receive(report);
                follow(report);
                if (metadata.watch) stops.push(metadata.watch(date, officeId, publish));
            }).catch(error => { if (alive) failed?.(error); });
            return () => { alive = false; for (const stop of stops) stop(); };
        },
        dispose() { for (const session of sessions.values()) session.dispose(); sessions.clear(); }
    };
}
