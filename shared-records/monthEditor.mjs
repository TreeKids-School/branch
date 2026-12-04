import { createEditorSession } from './client.mjs';
import { documentsAdapter } from './adapters.mjs';
import { GatewayError, scopeKey } from './core.mjs';

export function monthSelection(selection) {
    if (!selection || Object.keys(selection).sort().join(',') !== 'childId,month,officeId' || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(selection.month)) throw new GatewayError('invalid-month', '事業所・児童・年月を指定してください。');
    scopeKey({ officeId: selection.officeId, childId: selection.childId, date: `${selection.month}-01` });
    return Object.freeze(structuredClone(selection));
}

// The month is only a view. Every editor owns an immutable child/day and its
// revision. No monthly results map is ever submitted to the server.
export function createMonthEditor({ selection, transport, storage, storageKey = '', requestId, onChange = () => {} }) {
    const address = monthSelection(selection), editors = new Map();
    let loaded = false, disposed = false, flushPromise = null, stop = null;
    const view = () => ({ selection: address, loaded, disposed, rows: [...editors].map(([date, session]) => ({ date, ...session.view() })) });
    const emit = () => { if (!disposed) onChange(view()); };
    const get = date => {
        if (!loaded || disposed || !editors.has(date)) throw new GatewayError('editor-not-ready', '表示中の月の読込済みの日を選んでください。');
        return editors.get(date);
    };
    return {
        view,
        async load() {
            const records = await transport.month(address);
            if (disposed) return view();
            if (loaded) throw new GatewayError('already-loaded', '編集中の月は作り直さず、更新通知を使ってください。');
            if (!Array.isArray(records)) throw new GatewayError('invalid-response', '月の取得結果が不正です。');
            const byDate = new Map();
            for (const record of records) {
                if (!record || record.scope.officeId !== address.officeId || record.scope.childId !== address.childId || !record.scope.date.startsWith(`${address.month}-`) || byDate.has(record.scope.date)) throw new GatewayError('invalid-response', '別の児童・月または重複する記録が含まれています。');
                scopeKey(record.scope); byDate.set(record.scope.date, record);
            }
            const [year, month] = address.month.split('-').map(Number);
            const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
            for (let day = 1; day <= days; day++) {
                const date = `${address.month}-${String(day).padStart(2, '0')}`;
                const session = createEditorSession({ scope: { officeId: address.officeId, childId: address.childId, date }, app: 'documents', transport, storage, storageKey, requestId, initialRecord: byDate.get(date) || null });
                editors.set(date, session); await session.load();
                if (disposed) { session.dispose(); return view(); }
            }
            loaded = true;
            // Subscribe after the snapshot. The stream sends a fresh snapshot
            // on connection, covering updates that happened during the read.
            stop = transport.watchMonth?.(address, record => {
                if (disposed || !record || record.scope.officeId !== address.officeId || record.scope.childId !== address.childId) return;
                editors.get(record.scope.date)?.acceptLatest(record); emit();
            }, error => onChange({ ...view(), error: error.message }));
            emit(); return view();
        },
        edit(date, patch) { const value = documentsAdapter(get(date)).editContent(patch); emit(); return value; },
        flush() {
            if (disposed || !loaded) return Promise.reject(new GatewayError('editor-not-ready', '月の読込が完了していません。'));
            if (flushPromise) return flushPromise;
            // Freeze the target list before awaiting: a later edit is handled
            // by the next debounce; it cannot drag an untouched day into this save.
            const targets = [...editors].filter(([, session]) => { const v = session.view(); return v.dirty || v.pending; });
            flushPromise = (async () => {
                const saved = [], failed = [];
                for (const [date, session] of targets) {
                    if (disposed) break;
                    if (session.view().conflict) { failed.push({ date, code: 'revision-conflict', message: '他の保存があります。両方を確認してください。' }); continue; }
                    try { await documentsAdapter(session).save(); saved.push(date); }
                    catch (error) { failed.push({ date, code: error.code || 'save-failed', message: error.message }); }
                    emit();
                }
                return { saved, failed, disposed };
            })().finally(() => { flushPromise = null; emit(); });
            return flushPromise;
        },
        resolve(date, keepDraft) {
            const session = get(date);
            keepDraft ? session.resolveKeepDraft() : session.resolveUseLatest();
            emit(); return view();
        },
        dispose() { disposed = true; stop?.(); for (const session of editors.values()) session.dispose(); }
    };
}
