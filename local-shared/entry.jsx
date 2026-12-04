import { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import MemoPanel from '../branch/src/components/MemoPanel.jsx';
import { SupportImplementationRow } from './documents/SupportImplementationRow.tsx';
import { createEditorSession, localTransport } from '../shared-records/client.mjs';
import { diaryAdapter, documentsAdapter } from '../shared-records/adapters.mjs';
import { draftStorageKey, draftScopeKey } from '../branch/src/utils/reportScope.js';
import App from '../branch/src/App.jsx';
import MonthEditor from './MonthEditor.jsx';
import { localStorageCall, subscribeLocalDocument, localEditorLocks, localTaskStore, communicationDrafts } from './diaryRuntime.mjs';

const app = location.pathname === '/documents' ? 'documents' : 'diary';
const windowId = sessionStorage.getItem(`shared-local-window:${app}`) || crypto.randomUUID();
sessionStorage.setItem(`shared-local-window:${app}`, windowId);
const labels = { body: '通信本文', futurePlan: '今後の予定', resultInfo: '療育結果', supportContent: '療育内容', transportTime: '送迎時刻', endTime: '終了時刻', staffName: '担当職員', isCompleted: '入力完了' };

function LocalEditor() {
    const [date, setDate] = useState('2026-12-01');
    const [childId, setChild] = useState('demo-child');
    const [state, setState] = useState(null);
    const [message, setMessage] = useState('');
    const [busy, setBusy] = useState(false);
    const [tab, setTab] = useState('tree');
    const [closed, setClosed] = useState(false);
    const [history, setHistory] = useState(null);
    const [editorEpoch, setEditorEpoch] = useState(0);
    const scope = useMemo(() => ({ officeId: 'demo-office', childId, date }), [childId, date]);
    const transport = useMemo(() => localTransport({ app }), []);
    const session = useMemo(() => createEditorSession({ scope, app, transport, storage: localStorage, storageKey: windowId }), [scope, transport]);
    const diary = useMemo(() => diaryAdapter(session), [session]);
    const documents = useMemo(() => documentsAdapter(session), [session]);
    const preservePanelDraft = value => {
        if (app !== 'diary') return;
        localStorage.setItem(`${draftStorageKey(scope.date, scope.officeId, scope.childId)}:shared-local:${windowId}`, JSON.stringify({
            D: value.draft.body || '', baseD: value.base?.fields.body || '', scope: draftScopeKey(scope.date, scope.officeId, scope.childId), updatedAt: Date.now()
        }));
    };
    const resolve = keep => {
        try { const value = keep ? session.resolveKeepDraft() : session.resolveUseLatest(); preservePanelDraft(value); setState(value); setEditorEpoch(previous => previous + 1);
            setMessage(keep ? '自分が変更した項目だけを残しました。保存ボタンで確定してください。' : '最新版を表示しました。元の下書きも端末に保持しています。'); }
        catch (error) { setMessage(error.message); }
    };
    useEffect(() => {
        let alive = true, stop;
        setState(null); setMessage(''); setClosed(false); setHistory(null);
        session.load().then(value => {
            if (!alive) return;
            preservePanelDraft(value);
            setState(value);
            stop = transport.watch(scope, latest => {
                if (alive) { setState(session.acceptLatest(latest)); }
            }, error => { if (alive) setMessage(error.message); });
        }).catch(error => { if (alive) setMessage(error.message); });
        return () => { alive = false; stop?.(); session.dispose(); };
    }, [session, transport, scope]);

    const save = async () => {
        setBusy(true); setMessage('');
        try {
            const value = await session.save();
            if (!session.view().disposed) { setState(value); setMessage(`第${value.base?.revision || 0}版として保存しました。`); }
        } catch (error) { if (!session.view().disposed) { setState(session.view()); setMessage(error.message); } }
        finally { if (!session.view().disposed) setBusy(false); }
    };
    const saveTree = useCallback(async (...args) => {
        setBusy(true); setMessage('');
        try { const result = await diary.saveTree(...args); if (!session.view().disposed) setMessage(`第${session.view().base.revision}版を保存しました。`); return result; }
        catch (error) { if (!session.view().disposed) setMessage(error.message); throw error; }
        finally { if (!session.view().disposed) { setState(session.view()); setBusy(false); } }
    }, [diary, session]);
    const onDraftChange = useCallback(patch => {
        try {
            const draft = session.view().draft, changed = {};
            if (patch.D !== (draft.body || '')) changed.body = patch.D;
            if (patch.futurePlan !== (draft.futurePlan || '')) changed.futurePlan = patch.futurePlan;
            if (Object.keys(changed).length) setState(session.edit(changed));
        } catch (error) { setMessage(error.message); }
    }, [session]);
    const editContent = (field, value) => {
        try { setState(documents.editContent({ [field]: value })); setMessage('変更した項目だけが保存候補です。'); }
        catch (error) { setMessage(error.message); }
    };
    const loadHistory = async () => {
        const response = await fetch(`/api/${app}/history?scope=${encodeURIComponent(JSON.stringify(scope))}`, { headers: { 'X-Local-Gateway': '1' } });
        const result = await response.json(); if (!response.ok) { setMessage(result.message); return; } setHistory(result);
    };
    return <main className="min-h-screen bg-slate-100 text-slate-800">
        <header className="bg-slate-900 text-white px-5 py-4"><h1 className="text-xl font-black">{app === 'diary' ? '業務管理日誌' : '書類アプリ'} · 共通保存のローカル検証</h1>
            <p className="text-xs mt-2 text-slate-200">架空データ専用。本番Firestoreへの接続・移行・書き込みはありません。</p>
            <nav className="flex gap-4 mt-3 text-sm underline"><a href="/diary" target="_blank" rel="noreferrer">日誌の入力画面を開く</a><a href="/documents" target="_blank" rel="noreferrer">書類の入力画面を開く</a><a href="/diary-app" target="_blank" rel="noreferrer">日誌本体</a><a href="/documents-month" target="_blank" rel="noreferrer">書類の月単位保存</a></nav>
        </header>
        <section className="px-5 py-3 bg-white border-b flex flex-wrap items-center gap-3 text-sm">
            <label>児童 <select disabled={busy} value={childId} onChange={event => setChild(event.target.value)} className="border rounded p-1"><option value="demo-child">テスト児童A</option><option value="demo-child-b">テスト児童B</option></select></label>
            <label>対象日 <input type="date" disabled={busy} value={date} onChange={event => { if (event.target.value) setDate(event.target.value); }} className="border rounded p-1" /></label>
            <strong>第{state?.base?.revision || 0}版{state?.dirty ? ' · 未保存の変更あり' : ''}</strong>
            <span className="text-xs text-slate-500">正本はこの事業所・児童・日付の1件。通知のための定期全取得はありません。</span>
        </section>
        {message && <p role="status" className="p-3 bg-amber-50 text-amber-900 text-sm border-b">{message}</p>}
        {!state?.loaded ? <p className="p-8">対象日の正本を取得中…</p> : <>
            {state.conflict && <section role="alert" className="m-4 p-4 rounded-xl border-2 border-amber-400 bg-amber-50"><h2 className="font-black">別の保存がありました。自動上書きを止めています。</h2>
                <p className="text-xs mt-2">自分が開いた第{state.base?.revision || 0}版に対し、保存先は第{state.conflict.revision}版です。下書きと保存済みの両方を保持します。</p>
                <div className="grid md:grid-cols-2 gap-3 mt-3">{[['手元の下書き', state.draft], ['保存済みの最新版', state.conflict.fields]].map(([label, fields]) => <div key={label} className="p-3 bg-white rounded"><h3 className="font-bold">{label}</h3>{Object.entries(fields).map(([key, value]) => <p key={key} className="text-xs whitespace-pre-wrap mt-2"><strong>{labels[key] || key}：</strong>{Array.isArray(value) ? value.join('、') : String(value)}</p>)}</div>)}</div>
                <div className="flex gap-2 mt-3"><button disabled={busy || state.pending} onClick={() => resolve(true)} className="bg-amber-800 text-white p-2 rounded disabled:opacity-40">下書きの変更を残して再確認</button><button disabled={busy || state.pending} onClick={() => resolve(false)} className="border p-2 rounded bg-white disabled:opacity-40">最新版を使用</button></div>
            </section>}
            <section className="p-4 flex flex-wrap gap-3 items-center text-sm">
                <label>送迎時刻 <input type="time" value={state.draft.transportTime || ''} disabled={busy} onChange={event => setState(session.edit({ transportTime: event.target.value }))} className="border bg-white rounded p-1" /></label>
                <button disabled={busy || !state.dirty || !!state.conflict} onClick={save} className="bg-slate-800 text-white rounded px-4 py-2 disabled:opacity-40">{state.pending ? '同じ受付番号で保存結果を確認・再送' : '変更した項目だけ保存'}</button>
                <button onClick={loadHistory} className="border bg-white rounded px-3 py-2">この日の変更履歴</button>
                {app === 'diary' && closed && <button onClick={() => setClosed(false)} className="bg-green-700 text-white rounded p-2">入力画面を開き直す</button>}
            </section>
            {app === 'diary' ? !closed && <div className="m-4 bg-white rounded-2xl border overflow-hidden" style={{ height: '75dvh' }}>
                <MemoPanel externalSyncEnabled={false} key={`${childId}:${date}:${editorEpoch}`} draftNamespace={`shared-local:${windowId}`} child={{ id: childId, name: childId === 'demo-child' ? 'テスト児童A' : 'テスト児童B' }}
                    initialSharedDraft={{ scope: draftScopeKey(scope.date, scope.officeId, scope.childId), futurePlan: state.draft.futurePlan || '' }}
                    selectedDate={date} officeId="demo-office" result={diary.result()} messages={[]} tags={[]} staffList={[]} currentStaffName="ローカル検証職員"
                    activeTab={tab} setActiveTab={setTab} onDraftChange={onDraftChange} onSaveTree={saveTree} onClose={() => setClosed(true)}
                    onSave={async () => { throw new Error('この検証版は通信の共通保存を対象にしています。'); }} />
            </div> : <section className="m-4 p-4 bg-white rounded-xl border"><h2 className="font-black mb-3">書類の入力画面</h2>
                <label className="block text-sm font-bold mb-3">ツリー通信本文（正本）<textarea aria-label="書類アプリのツリー通信本文" value={state.draft.body || ''} onChange={event => editContent('externalInfo', event.target.value)} className="block mt-2 w-full h-28 border rounded p-2 font-normal" /></label>
                <p className="text-xs text-slate-500 mb-2">以下は書類アプリの支援実施記録の入力部品です。療育結果・今後の予定だけの変更で、通信本文を送り直しません。</p>
                <div className="overflow-auto"><div className="md:table w-full"><div className="hidden md:table-row font-bold text-sm"><div className="md:table-cell p-2">日付</div><div className="md:table-cell p-2">ツリー通信</div><div className="md:table-cell p-2">療育内容</div><div className="md:table-cell p-2">療育結果</div><div className="md:table-cell p-2">今後の予定</div></div>
                    <SupportImplementationRow row={{ childId, date: `${Number(date.slice(5, 7))}月${Number(date.slice(8))}日`, archived: false, content: documents.content() }} idx={0} isNewsletterCollapsed={false} isEditingDate={false}
                        onEditDate={() => setMessage('日付は上部の対象日で切り替えます。元の日のデータは移動しません。')} onFinishEditDate={() => {}} updateRowDate={() => {}}
                        toggleSupportContent={(index, value) => { const previous = state.draft.supportContent || []; editContent('supportContent', previous.includes(value) ? previous.filter(item => item !== value) : [...previous, value]); }}
                        updateRowContent={(index, field, value) => editContent(field, value)} handleSyncFromNewsletter={() => setMessage('すでに正本の本文を表示しています。別の本文をコピーする処理はありません。')}
                        archiveRow={() => setMessage('この検証版では削除・アーカイブは行いません。')} newsletters={{}} onSingleAiConvert={() => {}} onDeleteRow={() => setMessage('この検証版に削除窓口はありません。')} />
                </div></div>
            </section>}
            {!!state.alternatives?.length && <details className="m-4 p-3 bg-white border rounded"><summary>保持している競合候補（{state.alternatives.length}件）</summary>{state.alternatives.map((fields, index) => <pre key={index} className="text-xs whitespace-pre-wrap mt-2">{JSON.stringify(fields, null, 2)}</pre>)}</details>}
            {history && <section className="m-4 p-4 bg-white border rounded"><h2 className="font-bold">変更履歴（{history.length}件）</h2>{history.slice().reverse().map(item => <details key={item.requestId} className="mt-2 border-t pt-2 text-xs"><summary>第{item.revision}版 · {item.app === 'diary' ? '日誌' : '書類'} · {item.changed.map(key => labels[key] || key).join('、')}</summary><pre className="whitespace-pre-wrap">{JSON.stringify({ before: item.before?.fields, after: item.after.fields }, null, 2)}</pre></details>)}</section>}
        </>}
    </main>;
}
createRoot(document.getElementById('root')).render(location.pathname === '/documents-month' ? <MonthEditor /> : location.pathname === '/diary-app' ? <><div className="bg-amber-100 p-2 text-center font-bold">架空データ専用・共通保存のローカル検証 <a href="/documents-month" target="_blank" rel="noreferrer" className="underline">書類側の月一覧を開く</a></div><App storage={localStorageCall} subscribeDocument={subscribeLocalDocument} editorLocks={localEditorLocks} communicationDrafts={communicationDrafts} taskStore={localTaskStore} initialDate="2026-12-01" /></> : <LocalEditor />);
