export default function CommunicationConflict({ localText, reportText, sharedText, pending, error, onChoose }) {
    const copies = [{ label: '自分の下書き', text: localText }, { label: '日誌に保存されている本文', text: reportText }];
    if (typeof sharedText === 'string' && sharedText !== reportText) copies.push({ label: '共有先に保存されている本文', text: sharedText });
    return <section role="alert" className="p-3 bg-amber-50 border border-amber-300 rounded-2xl text-amber-900 space-y-3 mb-2">
        <h4 className="font-black text-sm">本文の競合：保存前に内容を確認してください</h4>
        <p className="text-xs leading-5">どちらも消さずに保持します。内容を確認し、保存する本文を選んでください。保存後も以前の本文を残します。</p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">{copies.map(copy => <div key={copy.label} className="p-3 bg-white rounded-xl border border-amber-200 space-y-2">
            <p className="text-xs font-bold">{copy.label}</p>
            <p className="text-xs leading-6 whitespace-pre-wrap break-words max-h-48 overflow-y-auto">{copy.text || '（空の本文）'}</p>
            <button type="button" disabled={pending} onClick={() => onChoose(copy.text || '')} className="w-full p-2 bg-amber-700 text-white rounded-lg text-xs font-bold disabled:opacity-40">{pending ? '確認して保存中…' : 'この本文を保存'}</button>
        </div>)}</div>
        {error && <p className="text-xs text-red-700 font-bold">{error}</p>}
    </section>;
}
