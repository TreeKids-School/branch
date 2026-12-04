import { useEffect, useMemo, useState } from 'react';
import { createMonthEditor } from '../shared-records/monthEditor.mjs';
import { localTransport } from '../shared-records/client.mjs';
import { SupportImplementationRow } from './documents/SupportImplementationRow';

const windowId = sessionStorage.getItem('shared-month-window') || crypto.randomUUID();
sessionStorage.setItem('shared-month-window', windowId);
const names = { body: '通信本文', resultInfo: '療育結果', supportContent: '療育内容', futurePlan: '今後の予定', isVerified: '確認済み' };
export default function MonthEditor() {
    const [month, setMonth] = useState('2026-12'), [childId, setChildId] = useState('demo-child');
    const [state, setState] = useState(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [auto, setAuto] = useState(true);
    const transport = useMemo(() => localTransport({ app: 'documents' }), []);
    const editor = useMemo(() => createMonthEditor({ selection: { officeId: 'demo-office', childId, month }, transport, storage: localStorage, storageKey: windowId, onChange: value => { setState(value); if (value.error) setMessage(value.error); } }), [month, childId, transport]);
    useEffect(() => {
        let alive = true; setState(null); setMessage(''); setBusy(false);
        editor.load().catch(error => { if (alive) setMessage(error.message); });
        return () => { alive = false; editor.dispose(); };
    }, [editor]);
    const save = async () => {
        setBusy(true); setMessage('');
        try {
            const result = await editor.flush();
            if (!result.disposed) setMessage(`${result.saved.length}日分を保存${result.failed.length ? `、${result.failed.length}日分は未保存（下書きを保持）` : ''}。${result.failed.map(item => `${item.date}：${item.message}`).join(' ')}`);
        } catch (error) { if (!editor.view().disposed) setMessage(error.message); }
        finally { if (!editor.view().disposed) setBusy(false); }
    };
    // Depend on draft contents, not acknowledgments or notification timestamps.
    // A conflict/failure stops automatic retries; explicit Save can retry the
    // same receipt without a repeated write or a notification loop.
    const dirtySignature = JSON.stringify(state?.rows.filter(row => row.dirty && !row.conflict && !row.pending).map(row => [row.date, row.draft]) || []);
    useEffect(() => {
        if (!auto || !state?.loaded || busy || dirtySignature === '[]') return;
        const timer = setTimeout(save, 2000); return () => clearTimeout(timer);
    }, [editor, auto, dirtySignature]);
    const edit = (date, field, value) => {
        try { editor.edit(date, { [field]: value }); setMessage('変更した日・項目だけを保存します。'); }
        catch (error) { setMessage(error.message); }
    };
    return <main className="min-h-screen bg-slate-100 text-slate-800">
        <header className="p-5 bg-slate-900 text-white"><h1 className="font-black text-xl">書類アプリ · 月単位の共通保存（ローカル）</h1><p className="mt-2 text-sm">架空データ専用。各日の正本を日誌と共有し、月全体の本文を送り直しません。</p><nav className="flex gap-5 mt-3 text-sm underline"><a href="/diary-app" target="_blank" rel="noreferrer">日誌本体で開く</a><a href="/diary" target="_blank" rel="noreferrer">日誌入力部品で比較</a></nav></header>
        <section className="p-4 bg-white border-b flex gap-4 flex-wrap items-center"><label>対象月 <input type="month" value={month} onChange={e => { if (e.target.value) setMonth(e.target.value); }} className="border rounded p-1" /></label><label>児童 <select value={childId} onChange={e => setChildId(e.target.value)} className="border rounded p-1"><option value="demo-child">テスト児童A</option><option value="demo-child-b">テスト児童B</option></select></label><label><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} /> 2秒後に変更項目だけ自動保存</label><button disabled={!state?.loaded || busy} onClick={save} className="rounded px-4 py-2 bg-green-800 text-white disabled:opacity-40">{busy ? '保存中…' : '変更した日だけ保存・再送'}</button></section>
        {message && <p role="status" className="p-3 bg-amber-50 text-sm">{message}</p>}
        {!state?.loaded ? <p className="p-6">1か月分を取得中…</p> : <section className="p-4 space-y-4">{state.rows.map(row => <article key={row.date} className="bg-white border rounded-xl p-4">
            <div className="flex gap-3 text-sm font-bold mb-2"><time>{row.date}</time><span>第{row.base?.revision || 0}版</span>{row.dirty && <span className="text-orange-700">未保存</span>}{row.pending && <span>保存結果の確認待ち</span>}</div>
            {row.conflict && <div role="alert" className="bg-amber-50 border-2 border-orange-400 p-3 mb-3 rounded"><strong>別の保存があります。自動上書きを止めています。</strong><div className="grid md:grid-cols-2 gap-4 mt-2">{[['手元の下書き', row.draft], ['正本の最新版', row.conflict.fields]].map(([label, fields]) => <div key={label}><b>{label}</b>{Object.keys(names).filter(key => fields[key] !== undefined).map(key => <p key={key} className="whitespace-pre-wrap text-sm mt-1">{names[key]}：{Array.isArray(fields[key]) ? fields[key].join('、') : String(fields[key])}</p>)}</div>)}</div><div className="flex gap-3 mt-3"><button disabled={row.pending} className="bg-amber-800 text-white rounded p-2" onClick={() => editor.resolve(row.date, true)}>変更項目を残して再確認</button><button disabled={row.pending} className="border rounded p-2" onClick={() => editor.resolve(row.date, false)}>最新版を使用</button></div></div>}
            <label className="block text-sm">通信本文<textarea aria-label={`${row.date}のツリー通信`} className="block border rounded w-full p-2 mt-1 min-h-20" value={row.draft.body || ''} onChange={e => edit(row.date, 'externalInfo', e.target.value)} /></label>
            <div className="md:table w-full"><SupportImplementationRow row={{ childId, date: `${Number(row.date.slice(5, 7))}月${Number(row.date.slice(8))}日`, archived: false, content: { externalInfo: row.draft.body || '', futurePlan: row.draft.futurePlan || '', supportContent: row.draft.supportContent || [], resultInfo: row.draft.resultInfo || '', isVerified: !!row.draft.isVerified } }} idx={0} isNewsletterCollapsed={false} isEditingDate={false}
                onEditDate={() => setMessage('日付は保存先として固定しています。別の日へ本文を移す操作はありません。')} onFinishEditDate={() => {}} updateRowDate={() => {}}
                updateRowContent={(index, field, value) => edit(row.date, field, value)} toggleSupportContent={(index, value) => edit(row.date, 'supportContent', (row.draft.supportContent || []).includes(value) ? row.draft.supportContent.filter(item => item !== value) : [...(row.draft.supportContent || []), value])}
                handleSyncFromNewsletter={() => setMessage('すでに日誌と同じ正本を表示しています。')} archiveRow={() => setMessage('削除・アーカイブはこの検証では無効です。')} newsletters={{}} onSingleAiConvert={() => {}} onDeleteRow={() => setMessage('削除はこの検証では無効です。')} /></div>
            {!!row.alternatives.length && <details className="text-xs mt-2"><summary>保持した競合候補：{row.alternatives.length}件</summary><pre className="whitespace-pre-wrap">{JSON.stringify(row.alternatives, null, 2)}</pre></details>}
        </article>)}</section>}
    </main>;
}
