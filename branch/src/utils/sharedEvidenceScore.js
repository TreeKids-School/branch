import { compareStudyMessage, normalizeStudyText } from './studyComparison.js';

// Every comparable memo/program counts once, even if several sentences match.
// The combined total also removes the same text copied between both sources.
export function scoreSharedCopies(report, childId, copies) {
    const unique = items => [...new Map(items.filter(item => normalizeStudyText(item.text).length >= 8)
        .map(item => [normalizeStudyText(item.text), item])).values()];
    const memos = unique((report?.allMessages?.[childId] || report?.messages?.[childId] || []).map(item => ({ ...item, source: 'memo' })));
    const programs = unique((report?.programs || []).map(item => ({ ...item, source: 'program' })));
    const evidence = unique([...memos, ...programs]);
    const matches = (item, text) => ['matched', 'partial'].includes(compareStudyMessage(item.text, text));
    const scored = Object.fromEntries(['legacy', 'office'].map(variant => {
        const copy = copies[variant];
        const text = copy?.text || '';
        const items = [...memos, ...programs].map(item => ({ ...item, match: compareStudyMessage(item.text, text) }));
        return [variant, { exists: !!copy?.exists, total: evidence.length, count: copy?.exists ? evidence.filter(item => matches(item, text)).length : 0,
            memoCount: copy?.exists ? memos.filter(item => matches(item, text)).length : 0, memoTotal: memos.length,
            programCount: copy?.exists ? programs.filter(item => matches(item, text)).length : 0, programTotal: programs.length, items }];
    }));
    const comparable = scored.legacy.exists && scored.office.exists && evidence.length > 0;
    const leader = comparable && scored.legacy.count !== scored.office.count ? (scored.legacy.count > scored.office.count ? 'legacy' : 'office') : null;
    return { copies: scored, leader, tied: comparable && !leader, noEvidence: !evidence.length,
        limited: !report?.allMessages || !report?.programs };
}
