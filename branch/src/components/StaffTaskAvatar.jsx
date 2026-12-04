export function staffTaskName(staff, id) {
    return staff?.name || [staff?.lastName, staff?.firstName].filter(Boolean).join(' ') || 'スタッフ情報なし';
}
export default function StaffTaskAvatar({ staff, staffId, date, onClick }) {
    const name = staffTaskName(staff, staffId);
    const color = staff?.iconColor || staff?.color || '#64748b';
    const label = `${name}：${date}の今後の予定を担当`;
    return <button type="button" onClick={event => { event.stopPropagation(); onClick?.(); }} title={label} aria-label={label}
        className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2 py-1 text-[10px] font-bold text-slate-700 shadow-sm hover:bg-tree-50">
        <span aria-hidden="true" className="w-6 h-6 rounded-full border border-black/10 inline-flex items-center justify-center flex-shrink-0" style={{ backgroundColor: color }}>
            <span className="rounded bg-white/90 text-slate-800 px-0.5 leading-4 text-[10px]">{Array.from(name.replace(/\s/g, '')).slice(0, 1).join('')}</span>
        </span><span>{name}</span>
    </button>;
}
