import { scoreSharedCopies } from './sharedEvidenceScore.js';
import { dailyPrograms } from './programComparison.js';

const fail = message => { throw Object.assign(new Error(message), { code: 'communication-audit-changed' }); };
export function auditEvidenceKey(report, childId) {
    if (!report?.allMessages || !report?.programs) fail('全メモ・プログラムを再取得してから確認してください。');
    return JSON.stringify({ memos: (report.allMessages[childId] || []).filter(item => typeof item?.text === 'string' && item.text.trim()).map(item => item.text).sort(),
        programs: report.programs.map(item => [item.title || '', item.text || '']).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) });
}

// Explicit one-child/one-day correction only. All reads precede the atomic
// history + three-copy write; a changed baseline never falls back to overwrite.
export function createAuditCorrectionWriter({ transact, reportRef, sharedRef, historyRef, id, now }) {
    return async request => {
        const { childId, date, officeId, userId, authorId, variant, baseD, baseCopies, evidenceKey } = request;
        if (!authorId || authorId !== userId) fail('ログイン状態が変わっています。開き直してください。');
        if (!childId || childId.includes('/') || !officeId || officeId.includes('/') || !/^20\d{2}-(0[1-9]|1[0-2])-\d{2}$/.test(date) ||
            new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date || !['legacy', 'office'].includes(variant) || typeof baseD !== 'string') fail('保存先を確認できません。');
        const reportId = `${officeId}_${date}`;
        const eventId = id();
        const timestamp = now();
        return transact(async transaction => {
            const report = reportRef(reportId);
            const legacy = sharedRef(childId, date);
            const office = sharedRef(childId, `${officeId}_${date}`);
            const reportSnap = await transaction.get(report);
            const legacySnap = await transaction.get(legacy);
            const officeSnap = await transaction.get(office);
            if (!reportSnap.exists()) fail('対象日の日誌がありません。');
            const current = reportSnap.data();
            const currentD = current.results?.[childId]?.D || '';
            const copies = Object.fromEntries([['legacy', legacySnap], ['office', officeSnap]].map(([key, snap]) => [key,
                { exists: snap.exists(), text: snap.exists() ? snap.data().tree_comm_text || '' : '' }]));
            if (currentD !== baseD || ['legacy', 'office'].some(key => !baseCopies?.[key] || copies[key].exists !== baseCopies[key].exists || copies[key].text !== baseCopies[key].text)) fail('本文が確認後に変わりました。再取得して比較し直してください。');
            const evidence = { allMessages: { [childId]: current.messages?.[childId] || [] }, programs: dailyPrograms(current.globalLog) };
            const limitedException = request.allowLimitedEvidence === true && evidenceKey === null;
            if (!limitedException && auditEvidenceKey(evidence, childId) !== evidenceKey) fail('チャットメモまたはプログラムが確認後に変わりました。再取得してください。');
            const scores = scoreSharedCopies(evidence, childId, copies);
            if (scores.leader !== variant || !copies[variant].text.trim()) fail('一致件数が多い本文を特定できません。比較し直してください。');
            const text = copies[variant].text;
            if (currentD === text && copies.legacy.text === text && copies.office.text === text) return { status: 'unchanged', text, date, childId, officeId, timestamp };
            transaction.set(historyRef(reportId, eventId), { reportId, childId, date, officeId, authorId, timestamp,
                kind: 'saved', source: 'monthly-audit-correction', chosenSource: variant,
                limitedEvidenceException: limitedException,
                previousReportD: currentD, previousSharedD: copies.legacy.text, previousOfficeSharedD: copies.office.text,
                proposedD: text, baseD, alternatives: [...new Set([currentD, copies.legacy.text, copies.office.text])],
                evidenceCounts: { legacy: scores.copies.legacy.count, office: scores.copies.office.count, total: scores.copies.legacy.total } });
            transaction.set(report, { results: { [childId]: { D: text } }, updatedAt: timestamp }, { merge: true });
            transaction.set(legacy, { tree_comm_text: text, updatedAt: timestamp }, { merge: true });
            transaction.set(office, { tree_comm_text: text, updatedAt: timestamp }, { merge: true });
            return { status: 'OK', text, date, childId, officeId, timestamp };
        });
    };
}
