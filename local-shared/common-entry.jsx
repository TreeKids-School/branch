import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../branch/src/App.jsx';
import { ClinicalSaveConflicts } from '../branch/src/components/ClinicalSaveConflicts.jsx';
import { createClinicalRuntime } from '../shared-records/clinicalRuntime.mjs';
import * as sdk from './firestoreMemorySdk.mjs';

function DocumentEditor() {
    const [childId, setChildId] = useState('demo-child'), [date, setDate] = useState('2026-12-01');
    const [base, setBase] = useState(null), [body, setBody] = useState(''), [futurePlan, setFuturePlan] = useState('');
    const [message, setMessage] = useState(''), [conflict, setConflict] = useState(null), [busy, setBusy] = useState(false);
    const generation = useRef(0), draft = useRef({ body: '', futurePlan: '' }); draft.current = { body, futurePlan };
    const [runtime] = useState(() => createClinicalRuntime(sdk, { db: sdk.firestore, auth: sdk.auth, app: 'documents', storage: localStorage, onConflict: setConflict }));
    const scope = { officeId: 'demo-office', childId, date };
    useEffect(() => {
        const current = ++generation.current; setBase(null); setMessage(''); setConflict(null);
        const ref = sdk.doc(sdk.firestore, 'communicationRecords', `demo-office~${childId}~${date}`);
        const stop = sdk.onSnapshot(ref, snapshot => {
            if (generation.current !== current) return;
            const value = snapshot.exists() ? snapshot.data() : { scope, revision: 0, fields: { body: '', futurePlan: '' } };
            setBase(previous => {
                if (!previous || (draft.current.body === (previous.fields.body || '') && draft.current.futurePlan === (previous.fields.futurePlan || ''))) {
                    setBody(value.fields.body || ''); setFuturePlan(value.fields.futurePlan || '');
                    return value;
                }
                if (previous.revision !== value.revision) setMessage('別の保存が届きました。下書きを保持しています。保存時に版番号を確認します。');
                return previous;
            });
            runtime.ingest(value.revision ? [value] : []);
        }, error => setMessage(error.message));
        return () => { generation.current++; stop(); };
    }, [childId, date, runtime]);
    const save = async () => {
        const current = generation.current, patch = {};
        if (body !== (base.fields.body || '')) patch.body = body;
        if (futurePlan !== (base.fields.futurePlan || '')) patch.futurePlan = futurePlan;
        if (!Object.keys(patch).length) { setMessage('変更はありません。保存要求を送っていません。'); return; }
        setBusy(true); setMessage('');
        try {
            const records = await runtime.saveShared(scope, patch, base.revision);
            if (current === generation.current) { const value = records?.find(record => record.scope.childId === childId && record.scope.date === date); if (value) setBase(value); setMessage(`保存しました。送信した項目：${Object.keys(patch).join('、')}`); }
        } catch (error) { if (current === generation.current) setMessage(error.message); }
        finally { if (current === generation.current) setBusy(false); }
    };
    const resolve = async choice => {
        setBusy(true);
        try {
            await runtime.resolve(conflict.id, choice);
            const value = runtime.record(scope); if (value) { setBase(value); setBody(value.fields.body || ''); setFuturePlan(value.fields.futurePlan || ''); }
            setConflict(null); setMessage('選択内容を反映しました。以前の候補は端末内にも保持しています。');
        } catch (error) { setMessage(error.message); }
        finally { setBusy(false); }
    };
    return <main className="p-5 max-w-4xl mx-auto space-y-4"><h1 className="text-xl font-black">書類側の共通保存確認（架空データ）</h1><p className="text-sm">日誌本体と同じ正本を使います。保存処理は実際の共通アダプター、接続先だけが端末内の検証用です。</p>
        <div className="flex gap-4"><label>児童<select value={childId} disabled={busy} onChange={e => setChildId(e.target.value)} className="border p-2 ml-2"><option value="demo-child">テスト児童A</option><option value="demo-child-b">テスト児童B</option></select></label><label>対象日<input type="date" value={date} disabled={busy} onChange={e => { if (e.target.value) setDate(e.target.value); }} className="border p-2 ml-2" /></label></div>
        <p role="status">{message}</p><p>第{base?.revision || 0}版</p>
        {conflict && <section role="alert" className="border-2 border-orange-500 p-4 rounded-xl"><h2 className="font-bold">保存を停止しました。両方の内容を保持しています。</h2><div className="grid grid-cols-2 gap-3 mt-3"><div><b>今回の変更</b><pre className="whitespace-pre-wrap">{JSON.stringify(conflict.details.draft, null, 2)}</pre></div><div><b>保存済みの最新版</b><pre className="whitespace-pre-wrap">{JSON.stringify(conflict.details.latest?.fields, null, 2)}</pre></div></div>{!conflict.details.candidates && <div className="flex gap-3 mt-3"><button disabled={busy} onClick={() => resolve('latest')} className="border p-2">最新版を使用</button><button disabled={busy} onClick={() => resolve('draft')} className="border p-2">自分の変更を保存</button></div>}</section>}
        <label className="block">通信本文<textarea aria-label="書類側の通信本文" value={body} disabled={!base} onChange={e => setBody(e.target.value)} className="block border p-3 w-full h-40 mt-2" /></label>
        <label className="block">今後の予定<textarea aria-label="書類側の今後の予定" value={futurePlan} disabled={!base} onChange={e => setFuturePlan(e.target.value)} className="block border p-3 w-full h-28 mt-2" /></label>
        <button disabled={!base || busy || !!conflict} onClick={save} className="bg-green-800 text-white rounded px-4 py-2 disabled:opacity-40">変更項目だけ保存</button>
    </main>;
}
function CommonPreview() {
    const [view] = useState(() => location.pathname.includes('common-documents') ? 'documents' : 'diary');
    const [error, setError] = useState('');
    useEffect(() => { const fail = event => setError(event.reason?.message || event.message || '保存に失敗しました。'); window.addEventListener('unhandledrejection', fail); window.addEventListener('error', fail); return () => { window.removeEventListener('unhandledrejection', fail); window.removeEventListener('error', fail); }; }, []);
    return <><header className="p-3 bg-amber-100 text-amber-950 text-sm"><b>共通保存・日誌本体のローカル検証（架空データ）</b><nav className="flex gap-5 mt-2 underline"><a href="/common-diary" target="_blank" rel="noreferrer">日誌本体</a><a href="/common-documents" target="_blank" rel="noreferrer">書類側の入力</a></nav></header>{error && <p role="alert" className="p-3 bg-red-50 text-red-800">{error}</p>}{view === 'diary' ? <><ClinicalSaveConflicts /><App initialDate="2026-12-01" /></> : <DocumentEditor />}</>;
}
createRoot(document.getElementById('root')).render(<CommonPreview />);
