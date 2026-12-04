import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { collection, doc, documentId, getDocFromServer, getDocs, getDocsFromServer, limit, orderBy, query, startAfter, where } from '../lib/clinicalFirestore';
import { AlertCircle, Calendar, History, Loader2, RefreshCw, X } from 'lucide-react';
import { firestore } from '../firebase';
import { lockErrorMessage } from '../utils/editLocks';
import { compareStudyHistory } from '../utils/studyComparison';

const PAGE_SIZE = 31;
const formatDate = value => {
    const date = new Date(`${value}T00:00:00`);
    return Number.isNaN(date.getTime()) ? value :
        `${value.replaceAll('-', '/')}（${'日月火水木金土'[date.getDay()]}）`;
};

const MATCH_LABELS = {
    matched: '同日の学習メモと全文一致', partial: '同日の学習メモと一部一致',
    unmatched: '一致未確認・要確認', 'no-memos': '学習メモなし', short: '文章が短く判定できません'
};
const ITEM_LABELS = { matched: '同日全文一致', partial: '同日一部一致', unmatched: '同日の本文に一致未確認', short: '短文のため判定対象外' };

function StudyEvidence({ evidence, comparison }) {
    if (!comparison) return null;
    const attention = comparison.status === 'unchecked' || comparison.status === 'unmatched' || evidence?.status === 'error';
    return <div className={`mx-4 mb-4 p-3 rounded-xl border text-xs ${attention ? 'bg-red-50 border-red-300 text-red-800' : 'bg-slate-50 border-slate-200 text-slate-700'}`}>
        <p className="font-bold">{!evidence ? '同日の学習メモ：照合待ち' : evidence.status === 'loading' ? '同日の学習メモ：照合中…' : evidence.status === 'error' ? `照合できませんでした。${evidence.error}` : evidence.missingReport ? '照合元の日報がありません' : MATCH_LABELS[comparison.status]}</p>
        {comparison.duplicateDates.length > 0 && <p className="mt-2 p-2 rounded-lg bg-red-100 text-red-800 font-bold">別日の通信と全文一致：{comparison.duplicateDates.map(formatDate).join('・')}<span className="block font-normal mt-1">通信同士が同じ文章です。同日の学習メモとの一致とは別に確認してください。</span></p>}
        {comparison.incomingDates.length > 0 && <p className="mt-2 font-bold">この本文には、{comparison.incomingDates.map(formatDate).join('・')}の学習メモと同じ文章もあります。日付を確認してください。</p>}
        {comparison.items.length > 0 && <details className="mt-2">
            <summary className="cursor-pointer font-bold">照合した学習メモを見る（{comparison.items.length}件）</summary>
            <div className="mt-3 space-y-3">{comparison.items.map((item, index) => <div key={item.id || index} className="border-t border-slate-200 pt-2">
                <p className="font-bold">{ITEM_LABELS[item.match]}</p>
                <p className="mt-1 whitespace-pre-wrap break-words leading-6">{item.text}</p>
                {item.otherDates.length > 0 && <p className="mt-1 font-bold text-red-800">この学習メモと別日の通信が全文一致：{item.otherDates.map(formatDate).join('・')}（日付ずれ・同文使用の確認候補）</p>}
            </div>)}</div>
        </details>}
    </div>;
}

// No all-report scan, listener, or edit lock. Evidence reads happen only on request.
export default function TreeHistoryModal({ child, officeId, untilDate, onClose, onChangeStatus }) {
    const [records, setRecords] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [hasMore, setHasMore] = useState(false);
    const [evidence, setEvidence] = useState({});
    const [checking, setChecking] = useState(false);
    const checkingRef = useRef(false);
    const [candidateRecords, setCandidateRecords] = useState([]);
    const [searching, setSearching] = useState(false);
    const [searchDone, setSearchDone] = useState(false);
    const [searchError, setSearchError] = useState(null);
    const searchCursorRef = useRef(null);
    const searchingRef = useRef(false);
    const comparisons = useMemo(() => compareStudyHistory(records, evidence, candidateRecords), [records, evidence, candidateRecords]);
    const uncheckedCount = records.filter(record => evidence[record.date]?.status !== 'ready').length;
    const cursorRef = useRef(null);
    const oldestDateRef = useRef(null);
    const busyRef = useRef(false);
    const mountedRef = useRef(false);
    const dialogRef = useRef(null);
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    const name = child.lastName ? `${child.lastName} ${child.firstName || ''}` : child.name;

    const loadPage = async (reset = false) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setLoading(true);
        setError(null);
        try {
            const ref = collection(firestore,'communicationRecords'); const prefix=officeId+'~'+child.id+'~';
            const [year, month] = untilDate.split('-').map(Number);
            const monthEnd = new Date(Date.UTC(year, month, 0, 12)).toISOString().slice(0, 10);
            // Find the stopping date with one read. Fetch bounded calendar months in
            // ascending order; descending name queries need an index in this database.
            if (reset || !oldestDateRef.current) {
                const first = await getDocs(query(ref,
                    where(documentId(),'>=',prefix),where(documentId(), '<=', prefix+monthEnd), orderBy(documentId(), 'asc'), limit(1)));
                if (!mountedRef.current) return;
                oldestDateRef.current = first.docs[0]?.data().scope.date || null;
                if (!oldestDateRef.current) {
                    setRecords([]);
                    setHasMore(false);
                    cursorRef.current = null;
                    return;
                }
            }
            const endDate = reset || !cursorRef.current ? monthEnd : cursorRef.current;
            const startDate = new Date(`${endDate}T12:00:00Z`);
            startDate.setUTCDate(1);
            const fromDate = startDate.toISOString().slice(0, 10);
            const constraints = [
                where(documentId(), '>=', prefix+fromDate),
                where(documentId(), '<=', prefix+endDate),
                orderBy(documentId(), 'asc'),
                limit(PAGE_SIZE)
            ];
            const snapshot = await getDocs(query(ref, ...constraints));
            if (!mountedRef.current) return;
            const page = [...snapshot.docs].reverse().slice(0, PAGE_SIZE);
            const entries = page.flatMap(doc => {
                const data = doc.data();
                const text = typeof data.fields?.body === 'string' ? data.fields.body : '';
                return /^\d{4}-\d{2}-\d{2}$/.test(data.scope.date) && text.trim()
                    ? [{ date: data.scope.date, text }] : [];
            });
            setRecords(previous => reset ? entries : [...previous, ...entries]);
            if (reset) {
                setEvidence({});
                setCandidateRecords([]);
                setSearchDone(false);
                searchCursorRef.current = null;
            }
            startDate.setUTCDate(startDate.getUTCDate() - 1);
            cursorRef.current = startDate.toISOString().slice(0, 10);
            setHasMore(fromDate > oldestDateRef.current);
        } catch (err) {
            console.warn('[Tree History] Failed to load communications:', err);
            if (mountedRef.current) setError(lockErrorMessage(err).replace('編集の開始', '履歴の読み込み'));
        } finally {
            busyRef.current = false;
            if (mountedRef.current) setLoading(false);
        }
    };

    const checkStudy = async () => {
        if (checkingRef.current || busyRef.current) return;
        const dates = records.filter(record => evidence[record.date]?.status !== 'ready').map(record => record.date);
        if (!dates.length) return;
        checkingRef.current = true;
        setChecking(true);
        setEvidence(previous => ({ ...previous, ...Object.fromEntries(dates.map(date => [date, { status: 'loading' }])) }));
        try {
            for (let offset = 0; offset < dates.length; offset += 4) {
                if (!mountedRef.current) break;
                const page = await Promise.all(dates.slice(offset, offset + 4).map(async date => {
                    try {
                        const reportId = officeId ? `${officeId}_${date}` : date;
                        const snapshot = await getDocFromServer(doc(firestore, 'reports', reportId));
                        return [date, { status: 'ready', missingReport: !snapshot.exists(), messages: snapshot.exists() ? snapshot.data().messages?.[child.id] || [] : [] }];
                    } catch (err) {
                        console.warn('[Study Comparison] Failed to load daily report:', err);
                        return [date, { status: 'error', error: lockErrorMessage(err).replace('編集の開始', '学習メモの読み込み') }];
                    }
                }));
                if (mountedRef.current) setEvidence(previous => ({ ...previous, ...Object.fromEntries(page) }));
            }
        } finally {
            checkingRef.current = false;
            if (mountedRef.current) setChecking(false);
        }
    };

    useEffect(() => {
        if (!loading && records.length) checkStudy();
        // New pages are checked once; read errors wait for an explicit retry.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [records, loading]);

    const searchOtherDates = async () => {
        if (searchingRef.current || busyRef.current) return;
        searchingRef.current = true;
        setSearching(true);
        setSearchError(null);
        try {
            const ref = collection(firestore,'communicationRecords'); const prefix=officeId+'~'+child.id+'~';
            const snapshot = await getDocsFromServer(query(ref,where(documentId(),'>=',prefix),where(documentId(),'<=',prefix+'2099-12-31'), orderBy(documentId(), 'asc'),
                ...(searchCursorRef.current ? [startAfter(searchCursorRef.current)] : []), limit(100)));
            if (!mountedRef.current) return;
            const entries = snapshot.docs.flatMap(item => {
                const text = item.data().fields?.body;
                return /^\d{4}-\d{2}-\d{2}$/.test(item.data().scope.date) && typeof text === 'string' && text.trim() ? [{ date: item.data().scope.date, text }] : [];
            });
            setCandidateRecords(previous => [...previous, ...entries]);
            searchCursorRef.current = snapshot.docs.at(-1) || searchCursorRef.current;
            setSearchDone(snapshot.docs.length < 100);
        } catch (err) {
            console.warn('[Study Comparison] Other-date search failed:', err);
            if (mountedRef.current) setSearchError('別日の通信を取得できませんでした。もう一度お試しください。');
        } finally {
            searchingRef.current = false;
            if (mountedRef.current) setSearching(false);
        }
    };

    useEffect(() => {
        mountedRef.current = true;
        loadPage(true);
        return () => { mountedRef.current = false; };
        // Parent keys the modal by user, child and date, so each view has its own request state.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        const previousFocus = document.activeElement;
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        dialogRef.current?.focus();
        const onKeyDown = event => {
            if (event.key === 'Escape') closeRef.current();
            if (event.key !== 'Tab') return;
            const buttons = [...dialogRef.current.querySelectorAll('button:not(:disabled), summary')];
            const first = buttons[0];
            const last = buttons.at(-1);
            if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
                event.preventDefault(); last?.focus();
            } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialogRef.current)) {
                event.preventDefault(); first?.focus();
            }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.body.style.overflow = previousOverflow;
            document.removeEventListener('keydown', onKeyDown);
            previousFocus?.focus();
        };
    }, []);

    return createPortal(
        <div className="fixed inset-0 z-[120] flex items-center justify-center p-3 md:p-6 no-print">
            <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={onClose} />
            <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="tree-history-title" tabIndex={-1}
                className="relative bg-white w-full max-w-2xl max-h-[90dvh] rounded-3xl shadow-2xl flex flex-col overflow-hidden outline-none">
                <header className="p-5 md:p-6 bg-tree-600 text-white flex items-start justify-between gap-3">
                    <div>
                        <h2 id="tree-history-title" className="font-black text-lg flex items-center gap-2"><History className="w-5 h-5" />ツリー通信の履歴</h2>
                        <p className="font-bold mt-2">{name}</p>
                        <p className="text-xs text-tree-100 mt-1">{untilDate.slice(0, 4)}年{Number(untilDate.slice(5, 7))}月 · 新しい順 · 1か月単位で表示 · 閲覧専用</p>
                    </div>
                    <button onClick={onClose} aria-label="履歴を閉じる" className="p-2 rounded-xl hover:bg-white/20"><X className="w-5 h-5" /></button>
                </header>
                <div className="px-4 py-3 border-b border-slate-100 bg-slate-50 space-y-2">
                    <button onClick={checkStudy} disabled={loading || checking || !uncheckedCount}
                        className="px-4 py-2 rounded-xl bg-tree-600 text-white text-xs font-bold disabled:opacity-40 flex items-center gap-2">
                        {checking && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        {checking ? '学習メモと照合中…' : uncheckedCount ? `学習メモと照合（未照合の${uncheckedCount}日分）` : records.length ? '表示中の記録は照合済み' : '学習メモと照合'}
                    </button>
                    <button onClick={searchOtherDates} disabled={loading || searching || searchDone} className="px-4 py-2 rounded-xl border border-red-200 text-red-700 bg-white text-xs font-bold disabled:opacity-50">
                        {searching ? '別日の同文を検索中…' : searchDone ? '別日の同文を検索済み' : candidateRecords.length ? 'さらに別日の同文を検索' : '別の日に同じ文章がないか検索'}
                    </button>
                    {searchError && <p role="alert" className="text-xs text-red-700">{searchError}</p>}
                    <p className="text-[11px] text-slate-500 leading-5">同日の「学習・ツリープリント・ツリー式学習・宿題・プリント」のメモを自動照合します。赤色は照合待ち・一致未確認です。別日検索では、この児童の通信を100件ずつ確認して一致日を表示します。言い換えや同文の使用もあるため、結果は確認の手がかりです。</p>
                </div>
                <div className="p-4 md:p-6 overflow-y-auto flex-1 space-y-4" aria-busy={loading}>
                    {records.map(record => (
                        <article key={record.date} className="rounded-2xl border border-slate-200 overflow-hidden">
                            <h3 className="px-4 py-3 bg-tree-50 text-tree-700 text-sm font-black flex items-center gap-2">
                                <Calendar className="w-4 h-4" /><time dateTime={record.date}>{formatDate(record.date)}</time>
                            </h3>
                            <p className="p-4 text-sm text-slate-700 leading-7 whitespace-pre-wrap break-words">{record.text}</p>
                            <StudyEvidence evidence={evidence[record.date]} comparison={comparisons[record.date]} />
                        </article>
                    ))}
                    {error && <div role="alert" className="rounded-2xl bg-red-50 text-red-700 p-4 text-sm flex items-start gap-2"><AlertCircle className="w-5 h-5 shrink-0" /><span>{error}</span></div>}
                    {!loading && !error && !records.length && <p className="py-8 text-center text-sm text-slate-500">{hasMore ? 'この期間に本文のあるツリー通信はありません。さらに過去の記録を確認できます。' : '保存されているツリー通信はありません。'}</p>}
                    {loading && <p role="status" className="py-6 flex items-center justify-center gap-2 text-sm text-slate-500"><Loader2 className="w-5 h-5 animate-spin" />履歴を読み込んでいます…</p>}
                    {!loading && (hasMore || error) && <button disabled={checking || searching} onClick={() => loadPage(!cursorRef.current)} className="w-full py-3 rounded-xl bg-tree-50 text-tree-700 font-bold text-sm hover:bg-tree-100 disabled:opacity-40">{error ? 'もう一度読み込む' : '前の月の履歴も表示'}</button>}
                </div>
                <footer className="border-t border-slate-100 p-4 flex items-center justify-between gap-2">
                    <button onClick={onChangeStatus} className="text-xs font-bold text-slate-500 px-3 py-2 rounded-xl hover:bg-slate-100">出席状態を変更</button>
                    <button disabled={loading || checking || searching} onClick={() => loadPage(true)} className="text-xs font-bold text-tree-700 px-3 py-2 rounded-xl hover:bg-tree-50 disabled:opacity-40 flex items-center gap-1"><RefreshCw className="w-3.5 h-3.5" />再読み込み</button>
                </footer>
            </section>
        </div>, document.body
    );
}
