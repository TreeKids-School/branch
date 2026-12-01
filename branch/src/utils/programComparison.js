import { compareStudyMessage } from './studyComparison.js';

export function programMessages(messages) {
    return (Array.isArray(messages) ? messages : []).filter(message => {
        if (typeof message?.text !== 'string') return false;
        const tags = (Array.isArray(message.tag) ? message.tag.join(' ') : String(message.tag || '')).normalize('NFKC');
        return /【プログラム】/.test(tags + message.text) || tags.split(/\s+/).includes('プログラム');
    });
}

export function dailyPrograms(log) {
    const list = log?.programs?.length ? log.programs : [{ title: log?.programTitle, summary: log?.programSummary }];
    return list.filter(Boolean).map(program => ({ title: String(program.title || ''), text: String(program.summary || '') }))
        .filter(program => program.title.trim() || program.text.trim());
}

export function comparePrograms(report, childId, text) {
    if (!report.programMessages || !report.programs) return { status: 'unchecked', items: [], source: '' };
    const personal = report.programMessages[childId] || [];
    const source = personal.length ? '児童のプログラムメモ' : '同日の日誌のプログラム（参加先の紐づけなし）';
    const items = (personal.length ? personal : report.programs).map(item => ({ ...item, match: compareStudyMessage(item.text, text) }));
    const comparable = items.filter(item => item.match !== 'short');
    const matched = personal.length ? comparable.length && comparable.every(item => item.match === 'matched') : comparable.some(item => item.match === 'matched');
    const status = !items.length ? 'no-programs' : !comparable.length ? 'short' : !text.trim() ? 'missing-body' : matched ? 'matched' :
        comparable.some(item => item.match === 'matched' || item.match === 'partial') ? 'partial' : 'unmatched';
    return { status, items, source };
}

export const programNeedsCheck = row => ['unmatched', 'partial', 'missing-body'].includes(row?.program?.status);
