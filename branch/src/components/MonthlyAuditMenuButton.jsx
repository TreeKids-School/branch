import { useEffect, useRef, useState } from 'react';
import { Menu, ClipboardCheck, ClipboardList } from 'lucide-react';

export default function MonthlyAuditMenuButton({ onOpen, onOpenTasks, disabled }) {
    const [open, setOpen] = useState(false);
    const root = useRef(null);
    useEffect(() => {
        if (!open) return;
        const close = event => { if (!root.current?.contains(event.target)) setOpen(false); };
        const escape = event => { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('pointerdown', close);
        document.addEventListener('keydown', escape);
        return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape); };
    }, [open]);
    return <div ref={root} className="relative">
        <button type="button" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(value => !value)}
            className="px-2.5 py-1.5 text-slate-600 hover:bg-slate-50 rounded-full border border-slate-200 shadow-sm flex items-center gap-1.5" title="メニュー">
            <Menu className="w-3.5 h-3.5" /><span className="text-[10px] font-black">メニュー</span>
        </button>
        {open && <div role="menu" aria-label="業務管理メニュー" className="absolute right-0 top-full mt-2 w-56 p-2 bg-white border border-slate-200 rounded-2xl shadow-xl z-[100]">
            {onOpenTasks && <button role="menuitem" disabled={disabled} onClick={() => { setOpen(false); onOpenTasks(); }}
                className="w-full text-left text-xs font-bold text-slate-700 hover:bg-tree-50 rounded-xl px-3 py-3 flex items-center gap-2 disabled:opacity-40">
                <ClipboardList className="w-4 h-4 text-tree-600" />スタッフのタスク
            </button>}
            <button role="menuitem" disabled={disabled} onClick={() => { setOpen(false); onOpen(); }}
                className="w-full text-left text-xs font-bold text-slate-700 hover:bg-tree-50 rounded-xl px-3 py-3 flex items-center gap-2 disabled:opacity-40">
                <ClipboardCheck className="w-4 h-4 text-tree-600" />全児童の月別照合
            </button>
        </div>}
    </div>;
}
