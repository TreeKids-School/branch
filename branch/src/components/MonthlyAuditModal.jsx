import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Loader2, RefreshCw, Search } from 'lucide-react';
import { monthlyAuditStore } from '../utils/monthlyAuditStore';
import { analyzeAuditMonth, auditMark, auditScopeKey, monthDates, hasSharedConflict, rowsWithSharedEvidence, AUDIT_ATTENDANCE_LABEL } from '../utils/monthlyAudit';
import { scoreSharedCopies } from '../utils/sharedEvidenceScore';
import { auditEvidenceKey } from '../utils/auditCorrection';

const SYMBOL_CLASS = { '×': 'text-red-600', '△': 'text-green-600', '●': 'text-slate-800', '—': 'text-blue-600' };
const SYMBOL_LABEL = { '×': '別日の日誌または共有先に同文あり', '△': '同日のチャットメモとの一致未確認', '●': '同日のチャットメモと全文または一文が一致', '—': 'チャットメモなし' };
const COPY_LABEL = { report: '正本の本文', legacy: '旧共有先の本文（日付のみID）', office: '旧共有先の本文（事業所付きID）' };
const ITEM_LABEL = { matched: 'メモ全文が一致', partial: 'メモ内の一文が一致', unmatched: '一致未確認', short: '短文のため判定対象外' };
const timeLabel = value => value ? new Date(value).toLocaleString('ja-JP') : '';
const isIndividualDay = date => [4, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());

export default function MonthlyAuditModal({ office, userId, projectId, selectedDate, onClose, onCorrect, store = monthlyAuditStore }) {
    const [month, setMonth] = useState(selectedDate.slice(0, 7));
    const [loaded, setLoaded] = useState(null);
    const [loading, setLoading] = useState(true);
    const [progress, setProgress] = useState([0, 0]);
    const [error, setError] = useState('');
    const [query, setQuery] = useState('');
    const [filter, setFilter] = useState('all');
    const [hideIndividualDays, setHideIndividualDays] = useState(false);
    const [checks, setChecks] = useState({});
    const [checking, setChecking] = useState(false);
    const [checkProgress, setCheckProgress] = useState([0, 0]);
    const [selected, setSelected] = useState(null);
    const [proposal, setProposal] = useState(null);
    const [correctionSaving, setCorrectionSaving] = useState(false);
    const [correctionMessage, setCorrectionMessage] = useState('');
    const correctionPending = useRef(false);
    const generation = useRef(0);
    const checkingRef = useRef(false);
    const dialogRef = useRef(null);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = () => { if (!correctionPending.current) onClose(); };
    const scope = useMemo(() => ({ month, officeId: office?.id, userId, projectId }), [month, office?.id, userId, projectId]);
    let scopeKey;
    let dates = [];
    try { scopeKey = auditScopeKey(scope); dates = monthDates(month); } catch { scopeKey = ''; }
    const visibleDates = hideIndividualDays ? dates.filter(date => !isIndividualDay(date)) : dates;
    const snapshot = loaded?.scopeKey === scopeKey ? loaded.snapshot : null;
    const rows = useMemo(() => snapshot ? analyzeAuditMonth(snapshot) : [], [snapshot]);
    const displayRows = useMemo(() => rowsWithSharedEvidence(rows, checks), [rows, checks]);
    const selectedRow = displayRows.find(row => row.id === selected);
    const selectedPrograms = selectedRow ? snapshot?.reports[selectedRow.date]?.programs : undefined;
    const sharedScores = selectedRow && checks[selectedRow.id]?.status === 'ready' ? scoreSharedCopies(snapshot?.reports[selectedRow.date], selectedRow.childId, checks[selectedRow.id].data) : null;
    const pendingExtra = rows.filter(row => checks[row.id]?.status !== 'ready');
    const symbols = Object.fromEntries(['●', '×', '△', '—'].map(mark => [mark, displayRows.filter(row => auditMark(row) === mark).length]));
    const children = useMemo(() => {
        if (!snapshot) return [];
        const roster = Object.assign({}, ...Object.values(snapshot.reports).map(report => report.names));
        for (const row of rows) roster[row.childId] = row.name;
        const grouped = Object.entries(roster).map(([id, name]) => ({ id, name, days: Object.fromEntries(displayRows.filter(row => row.childId === id).map(row => [row.date, row])) }));
        return grouped.filter(child => child.name.includes(query.trim()) && (filter === 'all' || Object.values(child.days).some(row => filter === '◆' ? hasSharedConflict(row) : auditMark(row) === filter)))
            .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    }, [snapshot, rows, displayRows, query, filter]);

    const load = async (refresh = false) => {
        if (correctionPending.current) return;
        const current = ++generation.current;
        setLoading(true); setError(''); setLoaded(null); setSelected(null); setChecks({});
        setProposal(null); setCorrectionMessage('');
        checkingRef.current = false; setChecking(false);
        try {
            if (!scopeKey) throw new Error('事業所・ログイン状態・対象月を確認してください。');
            const value = await store.loadMonth(scope, { refresh, onProgress: (done, total) => {
                if (generation.current === current) setProgress([done, total]);
            } });
            if (generation.current === current) setLoaded({ ...value, scopeKey });
            if (store.peekShared) {
                const cached = await Promise.all(analyzeAuditMonth(value.snapshot).map(async row => {
                    const data = await store.peekShared(scope, row);
                    return data ? [row.id, { status: 'ready', data }] : null;
                }));
                if (generation.current === current) setChecks(Object.fromEntries(cached.filter(Boolean)));
            }
        } catch (err) { if (generation.current === current) setError(err.message); }
        finally { if (generation.current === current) setLoading(false); }
    };
    useEffect(() => {
        load();
        return () => { generation.current++; };
        // Loads only when the user opens a different scope, never on filtering.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scopeKey]);

    const checkRows = async (targets, refresh = false) => {
        if (checkingRef.current || correctionPending.current || !targets.length || loading) return;
        checkingRef.current = true; setChecking(true); setCheckProgress([0, targets.length]);
        const current = generation.current;
        let done = 0;
        for (let index = 0; index < targets.length; index += 4) {
            if (generation.current !== current) return;
            await Promise.all(targets.slice(index, index + 4).map(async row => {
                if (generation.current === current) setChecks(previous => ({ ...previous, [row.id]: { status: 'loading' } }));
                try {
                    const data = await store.loadShared(scope, row, { refresh });
                    if (generation.current === current) setChecks(previous => ({ ...previous, [row.id]: { status: 'ready', data } }));
                } catch (err) {
                    if (generation.current === current) setChecks(previous => ({ ...previous, [row.id]: { status: 'error', error: err.message } }));
                } finally { done++; if (generation.current === current) setCheckProgress([done, targets.length]); }
            }));
        }
        if (generation.current === current) { checkingRef.current = false; setChecking(false); }
    };

    const reviewCorrection = (variant, allowLimitedEvidence = false) => {
        if (!onCorrect || correctionPending.current || sharedScores?.leader !== variant || (sharedScores.limited && !allowLimitedEvidence) || checking) return;
        const copies = checks[selectedRow.id].data;
        setCorrectionMessage('');
        setProposal({ name: selectedRow.name, officeName: office.name, rowId: selectedRow.id, scopeKey, scope: { ...scope },
            request: { ...scope, date: selectedRow.date, childId: selectedRow.childId, variant, baseD: selectedRow.text,
                baseCopies: Object.fromEntries(['legacy', 'office'].map(key => [key, { exists: copies[key].exists, text: copies[key].text }])),
                allowLimitedEvidence: allowLimitedEvidence && sharedScores.limited,
                evidenceKey: sharedScores.limited ? null : auditEvidenceKey(snapshot.reports[selectedRow.date], selectedRow.childId) }, text: copies[variant].text });
    };
    const refreshCorrectionEvidence = async (row, refreshShared = true) => {
        if (checkingRef.current || correctionPending.current || loading) return;
        const current = generation.current;
        checkingRef.current = true; setChecking(true); setCheckProgress([0, 1]); setProposal(null); setCorrectionMessage('');
        try {
            const updated = await store.refreshDay(scope, row.date);
            if (generation.current === current) setLoaded(previous => ({ ...previous, snapshot: updated }));
            const data = refreshShared ? await store.loadShared(scope, row, { refresh: true }) : null;
            if (generation.current === current) {
                if (data) setChecks(previous => ({ ...previous, [row.id]: { status: 'ready', data } }));
                setCorrectionMessage(`${row.date}の日報1件${refreshShared ? 'と共有先2件' : ''}を再取得しました。表示内容を確認してください。まだ上書きしていません。`);
            }
        } catch (err) {
            if (generation.current === current) {
                setChecks(previous => ({ ...previous, [row.id]: { status: 'error', error: err.message } }));
                setCorrectionMessage(`再取得できませんでした。本文は変更していません。${err.message}`);
            }
        } finally { if (generation.current === current) { checkingRef.current = false; setChecking(false); } }
    };
    const confirmCorrection = async () => {
        if (!proposal || !onCorrect || correctionPending.current || proposal.scopeKey !== scopeKey) return;
        correctionPending.current = true; setCorrectionSaving(true); setCorrectionMessage('');
        const current = generation.current;
        try {
            const result = await onCorrect(proposal.request);
            if (!['OK', 'unchanged'].includes(result?.status)) throw new Error('保存完了を確認できませんでした。再取得してください。');
            const updated = await store.applyCorrection(proposal.scope, result);
            const data = await store.peekShared(proposal.scope, { childId: result.childId, date: result.date });
            if (generation.current === current) {
                setLoaded(previous => ({ ...previous, snapshot: updated }));
                setChecks(previous => ({ ...previous, [proposal.rowId]: { status: 'ready', data } }));
                setProposal(null); setCorrectionMessage(`${result.date}の本文を反映しました。変更前の3本文は履歴に保持しています。`);
            }
        } catch (err) { if (generation.current === current) setCorrectionMessage(err.message); }
        finally { correctionPending.current = false; if (generation.current === current) setCorrectionSaving(false); }
    };
    useEffect(() => { setProposal(null); setCorrectionMessage(''); }, [scopeKey, selected]);

    useEffect(() => {
        const focus = document.activeElement;
        const overflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        dialogRef.current?.focus();
        const keydown = event => {
            if (event.key === 'Escape') onCloseRef.current();
            if (event.key !== 'Tab') return;
            const controls = [...dialogRef.current.querySelectorAll('button:not(:disabled),input,select,summary')];
            const first = controls[0], last = controls.at(-1);
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) { event.preventDefault(); last?.focus(); }
            else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) { event.preventDefault(); first?.focus(); }
        };
        document.addEventListener('keydown', keydown);
        return () => { document.body.style.overflow = overflow; document.removeEventListener('keydown', keydown); focus?.focus(); };
    }, []);

    return createPortal(<div className="fixed inset-0 z-[125] p-2 md:p-5 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center no-print">
        <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="monthly-audit-title" tabIndex={-1}
            className="bg-white w-full max-w-[1600px] h-[94dvh] rounded-2xl md:rounded-3xl flex flex-col overflow-hidden shadow-2xl outline-none">
            <header className="px-4 py-3 bg-tree-600 text-white flex justify-between gap-3 items-start">
                <div><h2 id="monthly-audit-title" className="text-lg font-black">全児童の月別照合</h2><p className="text-xs mt-1">{office?.name} · {onCorrect ? '照合・確認して本文を修正' : '閲覧・照合専用'}</p></div>
                <button disabled={correctionSaving} onClick={onClose} aria-label="月別照合を閉じる" className="p-2 rounded-lg hover:bg-white/20 disabled:opacity-40"><X className="w-5 h-5" /></button>
            </header>
            <div className="p-3 md:px-5 border-b space-y-2 shrink-0">
                <div className="flex flex-wrap items-center gap-2">
                    <label className="text-xs font-bold flex items-center gap-2">対象月<input disabled={correctionSaving} type="month" min="2000-01" max="2100-12" value={month} onChange={event => setMonth(event.target.value)} className="border rounded-lg px-2 py-1.5 text-sm bg-white" /></label>
                    <label className="flex items-center gap-1 border rounded-lg px-2 py-1.5"><Search className="w-3.5 h-3.5 text-slate-400" /><input aria-label="児童名で絞り込み" placeholder="児童名" value={query} onChange={event => setQuery(event.target.value)} className="text-xs w-28 outline-none" /></label>
                    <select aria-label="照合記号で絞り込み" value={filter} onChange={event => setFilter(event.target.value)} className="text-xs border rounded-lg p-2">
                        <option value="all">全児童</option><option value="×">×がある児童</option><option value="△">△がある児童</option><option value="●">●がある児童</option><option value="—">—がある児童</option><option value="◆">◆がある児童</option>
                    </select>
                    <label className="flex items-center gap-1.5 text-xs font-bold cursor-pointer"><input type="checkbox" checked={hideIndividualDays} onChange={event => setHideIndividualDays(event.target.checked)} className="accent-purple-600" />個別療育の日（木・土）を非表示</label>
                    <button disabled={loading || checking} onClick={() => load(true)} className="ml-auto text-xs border rounded-lg px-3 py-2 flex items-center gap-1 disabled:opacity-40"><RefreshCw className="w-3.5 h-3.5" />日報を再取得（最大{dates.length || 31}件）</button>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-bold">
                    <span>● 同日のチャットメモと一致{snapshot && `：${symbols['●']}`}</span>
                    <span className="text-red-600">× 別日の日誌・共有先に同文{snapshot && `：${symbols['×']}`}</span>
                    <span className="text-green-600">△ メモとの一致未確認{snapshot && `：${symbols['△']}`}</span>
                    <span className="text-blue-600">— チャットメモなし{snapshot && `：${symbols['—']}`}</span>
                    <span className="text-orange-600">◆ 同日の受け渡し用本文と相違{snapshot && `：${displayRows.filter(hasSharedConflict).length}`}</span>
                    <span className="inline-flex items-center gap-1 text-purple-800"><span className="w-3 h-3 rounded-sm bg-purple-100 border border-purple-200" />木・土：個別療育</span>
                </div>
                <p className="text-[11px] text-slate-500 leading-5">●はタグを問わず、同日のメモ全文（8文字以上）または一文（12文字以上）が通信に含まれる場合です。句読点・空白等の表記差は除いて比較します。言い換え・短文は△になる場合があります。×を優先表示。空欄は記録なし。記号を押すと根拠を表示します。</p>
                <p className="text-[11px] text-slate-500 leading-5">◆は同じ児童・同じ日の正本と旧共有先に残る本文の違いです。旧共有先は過去の調査用で、通常の保存では更新しません。違いだけで誤保存とは判定できません。未確認・取得失敗・未登録は一致扱いにしません。</p>
                <p className="text-[11px] text-slate-500 leading-5">記号は出席を表しません。欠席・キャンセル待ち・名簿登録なしの日に残った本文も調査のため表示します。「欠」「待」「外」はその日の登録状態です。古い取得データは詳細から日報1件を再取得して確認できます。</p>
                {snapshot && Object.values(snapshot.reports).some(report => report.exists && !report.allMessages) && <p className="text-xs text-orange-700">以前の取得データは学習タグのメモだけです。「日報を再取得」でタグ不問の全メモを照合できます。</p>}
                {loaded?.scopeKey === scopeKey && <p role="status" className="text-xs text-slate-600">{loaded.source === 'cache' ? '取得済みデータを使用（再読み取りなし）' : `今回の日報取得：${loaded.networkReads}件`} · 取得日時：{timeLabel(loaded.snapshot.fetchedAt)}{loaded.memoryOnly ? ' · 端末への保存ができないため、この起動中だけ再利用します' : ' · 端末内に保持済み'}。最新にする場合だけ再取得してください。</p>}
                <div className="flex flex-wrap items-center gap-2">
                    <button disabled={loading || checking || !pendingExtra.length} onClick={() => checkRows(pendingExtra)} className="text-xs font-bold bg-slate-100 hover:bg-slate-200 rounded-lg px-3 py-2 disabled:opacity-40">{checking ? `共有先を確認中 ${checkProgress[0]}/${checkProgress[1]}` : `未確認の共有先を照合（${pendingExtra.length}記録・最大${pendingExtra.length * 2}件）`}</button>
                    <span className="text-[11px] text-slate-500">◆の確認には共有先の取得が必要です。取得済みは使い回し、未確認分だけ取得します。集計は非表示の日を含む月全体です。</span>
                </div>
                {snapshot && <p className="text-[11px] text-slate-500">共有先：未確認 {displayRows.filter(row => row.sharedComparison.status === 'unchecked').length} · 取得失敗 {displayRows.filter(row => row.sharedComparison.status === 'error').length} · 本文一致 {displayRows.filter(row => row.sharedComparison.status === 'same').length} · 未登録 {displayRows.filter(row => row.sharedComparison.status === 'missing').length}</p>}
                {error && <div role="alert" className="text-xs bg-red-50 text-red-700 rounded-lg p-2">{error}<button onClick={() => load()} className="ml-3 underline font-bold">再試行</button></div>}
                {correctionMessage && <p role="status" className="text-xs font-bold bg-amber-50 border border-amber-200 rounded-lg p-2">{correctionMessage}</p>}
            </div>
            {loading ? <div role="status" className="flex-1 flex items-center justify-center gap-2 text-slate-500 text-sm"><Loader2 className="w-5 h-5 animate-spin" />月の日報を取得中 {progress[0]}/{progress[1] || dates.length}</div> : snapshot && <div className="flex-1 min-h-0 flex flex-col">
                <div className="flex-1 overflow-auto" aria-label="全児童の月別照合表">
                    <table className="border-collapse text-xs w-full" style={{ minWidth: visibleDates.length * 31 + 150 }}>
                        <thead className="sticky top-0 z-20 bg-slate-100"><tr><th scope="col" className="sticky left-0 z-30 bg-slate-100 border-b border-r px-3 py-2 text-left min-w-[140px]">児童名</th>
                            {visibleDates.map(date => <th key={date} scope="col" title={`${date}${isIndividualDay(date) ? '（個別療育）' : ''}`} className={`border-b border-r px-1 py-2 min-w-[31px] ${isIndividualDay(date) ? 'bg-purple-100 text-purple-900' : ''}`}>{Number(date.slice(-2))}</th>)}</tr></thead>
                        <tbody>{children.map(child => <tr key={child.id} className="border-b hover:bg-slate-50">
                            <th scope="row" title={child.id} className="sticky left-0 z-10 bg-white border-r px-3 py-2 text-left whitespace-nowrap font-bold">{child.name}</th>
                            {visibleDates.map(date => {
                                const row = child.days[date];
                                const mark = auditMark(row);
                                const title = row ? `${child.name} ${date}：${SYMBOL_LABEL[mark]}${row.duplicateDates.length ? `（${row.duplicateDates.join('・')}）` : ''}、同日メモ${row.items.filter(item => ['matched', 'partial'].includes(item.match)).length}/${row.items.length}件一致${hasSharedConflict(row) ? '、◆ 同日の受け渡し用本文と相違' : ''}、共有先${({ same: '一致', missing: '未登録', conflict: '相違あり', unchecked: '未確認', error: '取得失敗' })[row.sharedComparison.status]}、${AUDIT_ATTENDANCE_LABEL[row.attendance]}` : `${date}：記録なし`;
                                return <td key={date} className={`border-r text-center p-0 ${selected === row?.id ? 'bg-amber-100' : isIndividualDay(date) ? 'bg-purple-50' : ''}`}>
                                    {row ? <button disabled={correctionSaving} title={title} aria-label={title} onClick={() => setSelected(row.id)} className={`w-full py-2 font-black hover:bg-slate-100 ${SYMBOL_CLASS[mark]} ${hasSharedConflict(row) ? 'text-xs' : 'text-base'}`}>{mark}{hasSharedConflict(row) && <span className="text-orange-600">◆</span>}{['absent', 'waitlist', 'unregistered'].includes(row.attendance) && <span className="block text-[9px] font-bold text-slate-500">{({ absent: '欠', waitlist: '待', unregistered: '外' })[row.attendance]}</span>}</button> : <span title={title} className="block py-2">&nbsp;</span>}
                                </td>;
                            })}
                        </tr>)}</tbody>
                    </table>
                    {!children.length && <p className="p-8 text-center text-slate-500 text-sm">表示条件に該当する児童はいません。</p>}
                </div>
                {selectedRow && <div className="border-t border-slate-200 bg-slate-50 px-4 py-3 max-h-[38dvh] overflow-y-auto">
                    <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-black"><span className={SYMBOL_CLASS[auditMark(selectedRow)]}>{auditMark(selectedRow)}</span> {selectedRow.name} · {selectedRow.date}</h3><button disabled={correctionSaving} onClick={() => setSelected(null)} aria-label="照合の詳細を閉じる" className="p-1"><X className="w-4 h-4" /></button></div>
                    <div className="mt-2 rounded-lg border border-slate-200 bg-white p-2 text-xs"><p className="font-bold">当日の登録状態：{AUDIT_ATTENDANCE_LABEL[selectedRow.attendance]}</p>
                        {['absent', 'waitlist', 'unregistered'].includes(selectedRow.attendance) && <p className="mt-1">通常利用の登録がない日にも通信データが残っています。本文があることだけで、出席や正しい保存日とは判定できません。</p>}
                        <button disabled={checking || correctionSaving} onClick={() => refreshCorrectionEvidence(selectedRow, false)} className="underline mt-1 disabled:opacity-40">この日の名簿・本文を再確認（日報1件）</button>
                    </div>
                    {selectedRow.duplicateMatches.length > 0 && <div className="mt-2 text-xs rounded-lg border border-red-200 bg-red-50 p-3">
                        <p className="font-bold text-red-700">この日の日誌本文と一致した保存先（同文だけで日付ずれとは断定しません）</p>
                        {selectedRow.duplicateMatches.map(copy => <details key={`${copy.date}:${copy.source}`} className="mt-2">
                            <summary className="cursor-pointer font-bold text-red-700">{copy.date} · {COPY_LABEL[copy.source]} · {copy.exact ? '全文が完全一致' : '表記を整えると全文一致'}</summary>
                            {copy.differsFromDailyReport && <p className="mt-1 font-bold">この共有先の本文は、同じ日の日誌本文とは異なります。</p>}
                            {copy.fetchedAt && <p className="text-slate-500 mt-1">取得日時：{timeLabel(copy.fetchedAt)}</p>}
                            <p className="whitespace-pre-wrap leading-6 break-words bg-white rounded p-2 mt-1">{copy.text}</p>
                        </details>)}
                    </div>}
                    <div className="grid md:grid-cols-3 gap-3 mt-2 text-xs">
                        <div><h4 className="font-bold mb-1">日誌のツリー通信</h4><p className="whitespace-pre-wrap leading-6 break-words">{selectedRow.text || '（本文なし）'}</p></div>
                        <div><h4 className="font-bold mb-1">同日のチャットメモ（タグ不問）</h4>{selectedRow.items.length ? selectedRow.items.map((item, index) => <div key={item.id || index} className="mb-2"><p className="font-bold">{ITEM_LABEL[item.match]}</p><p className="whitespace-pre-wrap leading-6 break-words">{item.text}</p>{item.otherDates.length > 0 && <p className="text-red-600">このメモと一致する別日：{item.otherDates.join('・')}</p>}</div>) : <p>チャットメモがありません。</p>}</div>
                        <div><h4 className="font-bold mb-1">同日の日誌のプログラム（全{selectedPrograms?.length || 0}件）</h4>
                            {selectedPrograms?.length ? selectedPrograms.map((program, index) => <div key={index} className="mb-3 rounded-lg border border-purple-100 bg-purple-50/50 p-2">
                                <p className="font-bold text-purple-900">{index + 1}. {program.title || '名称未登録'}</p>
                                <p className="whitespace-pre-wrap leading-6 break-words mt-1">{program.text || '（内容未登録）'}</p>
                            </div>) : <p>{selectedPrograms ? '日誌のプログラムは登録されていません。' : '以前の取得データには含まれていません。「日報を再取得」で表示できます。'}</p>}
                        </div>
                    </div>
                    <div className="mt-3 border-t pt-2 text-xs"><h4 className="font-bold mb-2"><span className="text-orange-600">{hasSharedConflict(selectedRow) && '◆ '}</span>同日の受け渡し用本文との比較：{({ same: '本文一致', missing: '共有先は未登録', conflict: '本文に違いあり', unchecked: '未確認', error: '取得失敗' })[selectedRow.sharedComparison.status]}</h4>
                        <p className="text-slate-500 mb-2">上の日誌本文と、同じ児童・日付の共有先を比較します。取得日時が異なる場合もあります。</p>
                        {sharedScores && <p className="text-slate-600 mb-2">同日のチャットメモ・プログラムとの一致件数で比較します（全文または一文一致を各1件、合計は同文の重複を除外）。一致が多いことだけで正しい本文とは断定しません。{sharedScores.noEvidence ? ' 比較できる長さの材料がありません。' : sharedScores.tied ? ` 両方とも${sharedScores.copies.legacy.count}件で同数です。` : ''}{sharedScores.limited ? ' 以前の取得データでは材料が不足します。日報を再取得してください。' : ''}</p>}
                        {proposal && <section aria-label="本文修正の最終確認" className="rounded-xl border-2 border-amber-400 bg-amber-50 p-3 mb-3">
                            <h4 className="font-black text-sm">この児童・この日の本文を修正します</h4>
                            <p className="font-bold mt-1">{proposal.officeName} · {proposal.name} · {proposal.request.date}</p>
                            <p className="mt-1">採用元：{COPY_LABEL[proposal.request.variant]}。同じ児童・日付の正本だけを変更し、正本の変更前後は履歴に残します。旧共有先の2か所は変更しません。</p>
                            {proposal.request.allowLimitedEvidence && <p className="font-bold text-amber-900 mt-2">今回の特例：取得済みの限られた材料から候補を選びました。保存時には最新データで一致件数を再確認します。本文が変わった場合や候補が最多でなくなった場合は止めます。</p>}
                            <div className="grid md:grid-cols-2 gap-3 mt-2"><div><p className="font-bold">現在の日誌本文</p><p className="whitespace-pre-wrap leading-6 max-h-48 overflow-auto bg-white p-2 rounded">{proposal.request.baseD || '（空の本文）'}</p></div><div><p className="font-bold">反映する本文</p><p className="whitespace-pre-wrap leading-6 max-h-48 overflow-auto bg-white p-2 rounded">{proposal.text}</p></div></div>
                            <div className="flex gap-2 mt-3"><button disabled={correctionSaving} onClick={confirmCorrection} className="rounded-lg bg-amber-800 text-white px-3 py-2 font-bold disabled:opacity-40">{correctionSaving ? '変更確認・履歴保存中…' : `履歴を残して${proposal.request.date}に反映する`}</button><button disabled={correctionSaving} onClick={() => setProposal(null)} className="border rounded-lg bg-white px-3 py-2">キャンセル</button></div>
                        </section>}
                        <button disabled={checking} onClick={() => checkRows([selectedRow], checks[selectedRow.id]?.status === 'ready')} className="font-bold border rounded-lg px-3 py-2 bg-white disabled:opacity-40">{checks[selectedRow.id]?.status === 'ready' ? 'この記録の共有先を再取得（最大2件）' : 'この記録の共有先を確認（最大2件）'}</button>
                        {checks[selectedRow.id]?.status === 'error' && <p role="alert" className="text-red-600 mt-1">{checks[selectedRow.id].error}</p>}
                        {checks[selectedRow.id]?.status === 'ready' && <div className="grid md:grid-cols-2 gap-3 mt-2">{['legacy', 'office'].map(variant => {
                            const copy = checks[selectedRow.id].data[variant];
                            const differs = copy.exists && copy.text !== selectedRow.text;
                            const score = sharedScores.copies[variant];
                            const leading = sharedScores.leader === variant;
                            return <details key={variant} open={differs || leading} className={`border rounded-xl p-3 ${leading ? 'border-emerald-500 bg-emerald-50 ring-2 ring-emerald-200' : 'bg-white'}`}>
                                <summary className="font-bold cursor-pointer"><span className={differs ? 'text-orange-600' : ''}>受け渡し用（{variant === 'legacy' ? '日付のみID' : '事業所付きID'}）：{!copy.exists ? '未登録' : differs ? '◆ 日誌本文と違います' : '日誌本文と完全一致'}</span>
                                    {copy.exists && <span className="block mt-2 text-slate-800">一致 {score.count}/{score.total}件（重複除く） · チャット {score.memoCount}/{score.memoTotal} · プログラム {score.programCount}/{score.programTotal}</span>}
                                    {leading && <span className="inline-block mt-2 rounded-full bg-emerald-700 text-white px-2 py-1">こちらの一致件数が多い</span>}
                                    {sharedScores.tied && <span className="inline-block mt-2 rounded-full bg-slate-100 text-slate-600 px-2 py-1">一致件数は同数</span>}
                                </summary>
                                <p className="text-slate-500 mt-2">取得：{timeLabel(copy.fetchedAt)}{copy.source === 'cache' ? ' · 取得済みデータ' : ''}</p>
                                <p className="whitespace-pre-wrap leading-6 mt-2">{copy.exists ? copy.text || '（本文なし）' : '保存されていません。'}</p>
                                {leading && onCorrect && <div className="mt-3">
                                    {sharedScores.limited && <p className="text-amber-800 font-bold mb-2">古い取得データのため、まずこの日の全メモ・プログラムを取り直してください。上書きはまだ行いません。</p>}
                                    <button disabled={correctionSaving || checking || !copy.text.trim()} onClick={() => sharedScores.limited ? refreshCorrectionEvidence(selectedRow) : reviewCorrection(variant)} className="rounded-lg bg-emerald-700 text-white px-3 py-2 font-bold disabled:opacity-40">{correctionSaving ? '保存中…' : checking ? 'データを確認中…' : sharedScores.limited ? `${selectedRow.date}のデータを再取得して比較（最大3件）` : `この本文を${selectedRow.date}に反映（確認へ）`}</button>
                                    {sharedScores.limited && <button disabled={correctionSaving || checking || !copy.text.trim()} onClick={() => reviewCorrection(variant, true)} className="block mt-2 rounded-lg border border-amber-600 bg-amber-50 text-amber-900 px-3 py-2 font-bold disabled:opacity-40">今回の特例で、この本文の反映確認へ</button>}
                                </div>}
                                {copy.exists && score.items.length > 0 && <details className="mt-3 border-t pt-2"><summary className="cursor-pointer font-bold">一致の内訳を見る</summary>{score.items.map((item, index) => <div key={index} className="mt-2"><p className={`font-bold ${item.match === 'unmatched' ? 'text-slate-500' : 'text-emerald-700'}`}>{item.source === 'memo' ? 'チャットメモ' : `プログラム：${item.title || '名称未登録'}`} · {ITEM_LABEL[item.match]}</p><p className="whitespace-pre-wrap leading-6 break-words">{item.text}</p></div>)}</details>}
                            </details>;
                        })}</div>}
                    </div>
                </div>}
            </div>}
        </section>
    </div>, document.body);
}
