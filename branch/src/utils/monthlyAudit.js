import { learningMessages, compareStudyMessage, normalizeStudyText } from './studyComparison.js';
import { programMessages, dailyPrograms, comparePrograms, programNeedsCheck } from './programComparison.js';

export const NEEDS_EXTRA = new Set(['unmatched', 'partial', 'missing-body']);
export const needsExtraCheck = row => NEEDS_EXTRA.has(row.status) || programNeedsCheck(row);
export const hasSharedConflict = row => row?.sharedComparison?.status === 'conflict';
export const AUDIT_ATTENDANCE_LABEL = { regular: '通常利用の登録あり（出席実績の保証ではありません）', absent: '欠席登録', waitlist: 'キャンセル待ち登録', unregistered: 'その日の名簿に登録なし', unknown: '出席登録は未確認（取得データに含まれていません）' };

export function monthDates(month) {
    if (!/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/.test(month)) throw new Error('対象月を選択してください。');
    const [year, number] = month.split('-').map(Number);
    return Array.from({ length: new Date(Date.UTC(year, number, 0)).getUTCDate() }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`);
}

export function auditScopeKey(scope) {
    if (!scope.projectId || !scope.userId || !scope.officeId) throw new Error('ログイン状態と事業所の選択を確認してください。');
    monthDates(scope.month);
    return JSON.stringify([scope.projectId, scope.userId, scope.officeId, scope.month]);
}

// Cache only the fields needed for comparison, not the entire daily report.
export function compactAuditReport(date, data) {
    const names = {};
    for (const child of data?.children || []) if (child?.id && !child.isPlaceholder) names[child.id] = child.lastName ? `${child.lastName} ${child.firstName || ''}`.trim() : child.name || child.id;
    return { date, exists: data !== null, names, programs: dailyPrograms(data?.globalLog),
        attendance: Object.fromEntries((data?.children || []).filter(child => child?.id && !child.isPlaceholder)
            .map(child => [child.id, child.isAbsent ? 'absent' : child.isWaitlist ? 'waitlist' : 'regular'])),
        allMessages: Object.fromEntries(Object.entries(data?.messages || {}).map(([id, value]) => [id,
            (Array.isArray(value) ? value : []).filter(message => typeof message?.text === 'string' && message.text.trim())])),
        programMessages: Object.fromEntries(Object.entries(data?.messages || {}).map(([id, value]) => [id, programMessages(value)])),
        texts: Object.fromEntries(Object.entries(data?.results || {}).filter(([, value]) => typeof value?.D === 'string').map(([id, value]) => [id, value.D])),
        messages: Object.fromEntries(Object.entries(data?.messages || {}).map(([id, value]) => [id, learningMessages(value)])) };
}

export function summarizeAuditMessages(messages, text) {
    const items = messages.map(message => ({ ...message, match: compareStudyMessage(message.text, text) }));
    const comparable = items.filter(item => item.match !== 'short');
    const status = !items.length ? 'no-memos' : !text.trim() ? 'missing-body' : !comparable.length ? 'short' :
        comparable.every(item => item.match === 'matched') ? 'matched' :
            comparable.some(item => item.match === 'matched' || item.match === 'partial') ? 'partial' : 'unmatched';
    return { items, status };
}

export function analyzeAuditMonth(snapshot) {
    const names = Object.assign({}, ...Object.values(snapshot.reports).map(report => report.names));
    const rows = [];
    for (const report of Object.values(snapshot.reports)) {
        const memoSource = report.allMessages || report.messages;
        const ids = new Set([...Object.keys(report.texts), ...Object.keys(memoSource), ...Object.keys(report.programMessages || {})]);
        for (const childId of ids) {
            const text = report.texts[childId] || '';
            const messages = memoSource[childId] || [];
            if (!text.trim() && !messages.length && !report.programMessages?.[childId]?.length) continue;
            rows.push({ id: `${report.date}:${childId}`, childId, name: names[childId] || childId, date: report.date, text,
                attendance: report.attendance ? report.attendance[childId] || 'unregistered' : 'unknown',
                ...summarizeAuditMessages(messages, text), program: comparePrograms(report, childId, text) });
        }
    }
    const byChild = new Map();
    for (const row of rows) {
        if (!byChild.has(row.childId)) byChild.set(row.childId, []);
        byChild.get(row.childId).push(row);
    }
    for (const row of rows) {
        const others = byChild.get(row.childId).filter(other => other.date !== row.date);
        const ownText = normalizeStudyText(row.text);
        row.duplicateDates = ownText.length < 20 ? [] : others.filter(other => normalizeStudyText(other.text) === ownText).map(other => other.date).sort();
        row.items = row.items.map(item => {
            const text = normalizeStudyText(item.text);
            return { ...item, otherDates: text.length < 20 ? [] : others.filter(other => normalizeStudyText(other.text).includes(text)).map(other => other.date).sort() };
        });
        row.program.items = row.program.items.map(item => {
            const text = normalizeStudyText(item.text);
            return { ...item, otherDates: text.length < 20 ? [] : others.filter(other => normalizeStudyText(other.text).includes(text)).map(other => other.date).sort() };
        });
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name, 'ja') || a.date.localeCompare(b.date));
}

export function rowsWithSharedEvidence(rows, checks) {
    const shared = Object.entries(checks).flatMap(([id, check]) => {
        if (check.status !== 'ready') return [];
        const row = rows.find(row => row.id === id);
        if (!row) return [];
        return ['legacy', 'office'].filter(variant => check.data[variant]?.exists && check.data[variant].text.trim())
            .map(variant => ({ childId: row.childId, date: row.date, source: variant, text: check.data[variant].text, fetchedAt: check.data[variant].fetchedAt }));
    });
    return rows.map(row => {
        const text = normalizeStudyText(row.text);
        const duplicateMatches = text.length < 20 ? [] : [
            ...rows.filter(other => other.childId === row.childId && other.date !== row.date && normalizeStudyText(other.text) === text)
                .map(other => ({ date: other.date, source: 'report', text: other.text })),
            ...shared.filter(copy => copy.childId === row.childId && copy.date !== row.date && normalizeStudyText(copy.text) === text)
        ].map(copy => {
            const report = rows.find(other => other.childId === row.childId && other.date === copy.date);
            return { ...copy, exact: copy.text === row.text, differsFromDailyReport: copy.source !== 'report' && !!report && normalizeStudyText(report.text) !== text };
        }).sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source));
        const check = checks[row.id];
        const copies = check?.status === 'ready' ? ['legacy', 'office'].filter(variant => check.data[variant]?.exists)
            .map(variant => ({ source: variant, text: check.data[variant].text, fetchedAt: check.data[variant].fetchedAt,
                differs: check.data[variant].text !== row.text })) : [];
        const sharedComparison = { copies, status: check?.status !== 'ready' ? (check?.status === 'error' ? 'error' : 'unchecked') :
            copies.some(copy => copy.differs) ? 'conflict' : copies.length ? 'same' : 'missing' };
        return { ...row, duplicateDates: [...new Set(duplicateMatches.map(copy => copy.date))], duplicateMatches, sharedComparison };
    });
}

export function auditMark(row) {
    if (!row) return '';
    if (row.duplicateDates.length) return '×';
    if (row.items.some(item => item.match === 'matched' || item.match === 'partial')) return '●';
    return row.items.length ? '△' : '—';
}

// Dependencies are read-only. In-flight requests and completed snapshots are
// shared across modal instances; comparison/filtering never calls these readers.
export function createMonthlyAuditStore({ readReport, readShared, cache, now = () => new Date().toISOString() }) {
    const memory = new Map();
    const pending = new Map();
    const failures = new Set();
    async function restore(key) {
        if (memory.has(key)) return memory.get(key);
        try {
            const stored = await cache.get(key);
            if (stored?.schema === 1 && stored.key === key) { memory.set(key, stored); return stored; }
        } catch { failures.add(key); }
        return null;
    }
    async function retain(key, value) {
        const stored = { ...value, schema: 1, key };
        memory.set(key, stored);
        try { await cache.set(key, stored); } catch { failures.add(key); }
        return stored;
    }
    function once(key, work) {
        if (pending.has(key)) return pending.get(key);
        const promise = work().finally(() => { if (pending.get(key) === promise) pending.delete(key); });
        pending.set(key, promise);
        return promise;
    }
    return {
        refreshDay(scope, date) {
            const scopeKey = auditScopeKey(scope);
            if (!monthDates(scope.month).includes(date)) return Promise.reject(new Error('対象月の日付を選択してください。'));
            return once(`day:${scopeKey}:${date}`, async () => {
                const data = await readReport(scope, date);
                const fetchedAt = now();
                const key = `month-v1:${scopeKey}`;
                const saved = await restore(key);
                if (!saved) throw new Error('月の日報を開き直してください。');
                return retain(key, { ...saved, reports: { ...saved.reports, [date]: compactAuditReport(date, data) },
                    fetchedAtByDate: { ...saved.fetchedAtByDate, [date]: fetchedAt } });
            });
        },
        loadMonth(scope, { refresh = false, onProgress } = {}) {
            const key = `month-v1:${auditScopeKey(scope)}`;
            return once(key, async () => {
                const saved = await restore(key);
                if (!refresh && saved?.complete) return { snapshot: saved, source: 'cache', networkReads: 0, memoryOnly: failures.has(key) };
                let snapshot = { reports: refresh ? {} : saved?.reports || {}, fetchedAtByDate: refresh ? {} : saved?.fetchedAtByDate || {}, complete: false, scope: { ...scope } };
                const dates = monthDates(scope.month);
                const missing = dates.filter(date => !snapshot.reports[date]);
                let reads = 0;
                onProgress?.(dates.length - missing.length, dates.length);
                for (let index = 0; index < missing.length; index += 4) {
                    const chunk = missing.slice(index, index + 4);
                    const responses = await Promise.allSettled(chunk.map(async date => {
                        reads++;
                        const data = await readReport(scope, date);
                        return { date, report: compactAuditReport(date, data), fetchedAt: now() };
                    }));
                    const errors = [];
                    responses.forEach((response, offset) => {
                        if (response.status === 'fulfilled') {
                            snapshot.reports[response.value.date] = response.value.report;
                            snapshot.fetchedAtByDate[response.value.date] = response.value.fetchedAt;
                        } else errors.push(chunk[offset]);
                    });
                    snapshot = await retain(key, snapshot);
                    onProgress?.(Object.keys(snapshot.reports).length, dates.length);
                    if (errors.length) throw new Error(`${errors.join('・')}の日報を取得できませんでした。再試行では取得済みの日報を使い回します。`);
                }
                snapshot = await retain(key, { ...snapshot, complete: true, fetchedAt: now() });
                return { snapshot, source: 'server', networkReads: reads, memoryOnly: failures.has(key) };
            });
        },
        loadShared(scope, row, { refresh = false } = {}) {
            const scopeKey = auditScopeKey(scope);
            if (!row.childId || !monthDates(scope.month).includes(row.date)) return Promise.reject(new Error('対象月・児童が一致しません。'));
            const read = variant => {
                const key = `shared-v1:${scopeKey}:${JSON.stringify([row.childId, row.date, variant])}`;
                return once(key, async () => {
                    const stored = await restore(key);
                    if (!refresh && stored?.complete) return { ...stored, source: 'cache' };
                    const data = await readShared(scope, row.childId, row.date, variant);
                    const value = await retain(key, { complete: true, fetchedAt: now(), exists: data !== null, text: typeof data?.text === 'string' ? data.text : '' });
                    return { ...value, source: 'server', memoryOnly: failures.has(key) };
                });
            };
            // Preserve a successful half in cache when the other read fails.
            return Promise.all([read('legacy'), read('office')]).then(([legacy, office]) => ({ legacy, office }));
        },
        loadMismatchShared(scope, row, options) {
            if (!needsExtraCheck(row)) return Promise.reject(new Error('追加確認は不一致・一部一致・本文なしの記録だけが対象です。'));
            return this.loadShared(scope, row, options);
        },
        async peekShared(scope, row) {
            const scopeKey = auditScopeKey(scope);
            if (!row.childId || !monthDates(scope.month).includes(row.date)) return null;
            const values = await Promise.all(['legacy', 'office'].map(variant =>
                restore(`shared-v1:${scopeKey}:${JSON.stringify([row.childId, row.date, variant])}`)));
            return values.every(value => value?.complete) ? {
                legacy: { ...values[0], source: 'cache' }, office: { ...values[1], source: 'cache' }
            } : null;
        },
        peekMismatchShared(scope, row) { return needsExtraCheck(row) ? this.peekShared(scope, row) : Promise.resolve(null); },
        async applyCorrection(scope, result) {
            const scopeKey = auditScopeKey(scope);
            if (result.officeId !== scope.officeId || !monthDates(scope.month).includes(result.date) || typeof result.text !== 'string') throw new Error('修正結果の保存先が一致しません。');
            const key = `month-v1:${scopeKey}`;
            const saved = await restore(key);
            if (!saved?.reports[result.date]) throw new Error('保存は完了しました。日報を再取得してください。');
            const report = saved.reports[result.date];
            const snapshot = await retain(key, { ...saved, reports: { ...saved.reports, [result.date]: { ...report, texts: { ...report.texts, [result.childId]: result.text } } },
                fetchedAtByDate: { ...saved.fetchedAtByDate, [result.date]: result.timestamp } });
            for (const variant of ['legacy', 'office']) await retain(`shared-v1:${scopeKey}:${JSON.stringify([result.childId, result.date, variant])}`,
                { complete: true, exists: true, text: result.text, fetchedAt: result.timestamp });
            return snapshot;
        }
    };
}
