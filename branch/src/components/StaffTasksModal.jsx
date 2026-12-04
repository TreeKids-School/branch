import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, RefreshCw, ClipboardList } from 'lucide-react';
import StaffTaskAvatar, { staffTaskName } from './StaffTaskAvatar';
import { isPendingTask } from '../utils/staffTasks';

export default function StaffTasksModal({ date, officeName, tasks, staffList, loading, error, fetchedAt, initialChildId = '', onRefresh, onClose }) {
    const [dayOnly, setDayOnly] = useState(false), [staffId, setStaffId] = useState(''), [showCompleted, setShowCompleted] = useState(false), [childOnly, setChildOnly] = useState(!!initialChildId);
    const dialog = useRef(null), close = useRef(onClose); close.current = onClose;
    useEffect(() => {
        const previous = document.activeElement, overflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden'; dialog.current?.focus();
        const keyboard = event => {
            if (event.key === 'Escape') close.current();
            if (event.key !== 'Tab') return;
            const controls = [...dialog.current.querySelectorAll('button:not(:disabled), input, select, a[href]')];
            if (event.shiftKey && (document.activeElement === controls[0] || document.activeElement === dialog.current)) { event.preventDefault(); controls.at(-1)?.focus(); }
            else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0]?.focus(); }
        };
        document.addEventListener('keydown', keyboard);
        return () => { document.body.style.overflow = overflow; document.removeEventListener('keydown', keyboard); previous?.focus(); };
    }, []);
    const staffById = Object.fromEntries(staffList.map(staff => [staff.id, staff]));
    const visible = tasks.filter(task => (!dayOnly || task.date === date) && (!staffId || task.staffId === staffId) && (!childOnly || task.childId === initialChildId) && (showCompleted || isPendingTask(task)));
    return createPortal(<div className="fixed inset-0 z-[13000] bg-slate-900/50 p-3 md:p-6 flex items-center justify-center" onClick={onClose}>
        <section ref={dialog} role="dialog" aria-modal="true" aria-labelledby="staff-tasks-title" tabIndex={-1} onClick={event => event.stopPropagation()} className="bg-white rounded-3xl shadow-2xl w-full max-w-3xl max-h-[90dvh] flex flex-col outline-none">
            <header className="bg-tree-600 text-white p-5 rounded-t-3xl flex justify-between items-start"><div><h2 id="staff-tasks-title" className="text-lg font-black flex gap-2 items-center"><ClipboardList className="w-5 h-5" />スタッフのタスク</h2><p className="text-xs mt-2">{officeName} · {date.slice(0, 7)} · 閲覧専用</p></div><button aria-label="タスクを閉じる" onClick={onClose} className="p-2 rounded-lg hover:bg-white/20"><X className="w-5 h-5" /></button></header>
            <div className="p-4 border-b flex flex-wrap gap-3 items-center text-xs"><label>担当 <select value={staffId} onChange={event => setStaffId(event.target.value)} className="border rounded-lg p-1"><option value="">全スタッフ</option>{staffList.map(staff => <option key={staff.id} value={staff.id}>{staffTaskName(staff, staff.id)}</option>)}</select></label><label><input type="checkbox" checked={dayOnly} onChange={event => setDayOnly(event.target.checked)} /> {date}だけ</label><label><input type="checkbox" checked={showCompleted} onChange={event => setShowCompleted(event.target.checked)} /> 完了済みも表示</label>{initialChildId && <label><input type="checkbox" checked={childOnly} onChange={event => setChildOnly(event.target.checked)} /> この児童だけ</label>}<button onClick={onRefresh} disabled={loading} className="ml-auto border rounded-lg p-2 flex gap-1 items-center disabled:opacity-40"><RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />再読込</button></div>
            <div className="overflow-y-auto p-4 space-y-3" aria-busy={loading}>{loading ? <p className="text-sm text-slate-500">タスクを取得しています…</p> : error ? <p role="alert" className="text-sm text-red-700">{error}　再読込で再試行できます。</p> : !visible.length ? <p className="text-sm text-slate-500">この条件のタスクはありません。</p> : visible.map(task => <article key={task.id} className={`border rounded-2xl p-4 ${task.date === date ? 'border-tree-300 bg-tree-50/40' : 'border-slate-200'}`}><div className="flex justify-between gap-3 flex-wrap text-xs"><span className="font-bold">{task.date}{task.date === date ? '（表示中の日）' : ''}</span><span className={isPendingTask(task) ? 'text-amber-700' : 'text-slate-500'}>{isPendingTask(task) ? '未完了' : '完了・取消'}</span></div><p className="font-bold text-sm my-3">{task.title}</p><StaffTaskAvatar staff={staffById[task.staffId]} staffId={task.staffId} date={task.date} />{task.assignmentMismatch && <p className="text-red-700 text-xs mt-2">保存先と担当スタッフIDが異なります。担当アイコンの自動表示から除外しています。</p>}{task.href && <a className="block text-xs text-tree-700 underline mt-3" href={task.href} target="_blank" rel="noopener noreferrer">書類アプリで確認</a>}</article>)}</div>
            <footer className="p-4 border-t text-[11px] text-slate-500">担当・担当日は書類アプリのタスクから表示します。日付切替や絞り込みでは再取得しません。{fetchedAt && <span className="block mt-1">取得：{new Date(fetchedAt).toLocaleString('ja-JP')}</span>}</footer>
        </section>
    </div>, document.body);
}
