const owns = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

export function changedResultFields(previous = {}, next = {}) {
    return Object.fromEntries(Object.entries(next).filter(([key, value]) =>
        value !== undefined && JSON.stringify(value) !== JSON.stringify(previous[key])));
}

export function metadataOnlyReport(data) {
    const keys = ['children', 'summaryC', 'dailyTable', 'globalLog', 'changeLogs', 'updatedAt'];
    return Object.fromEntries(keys.filter(key => owns(data, key)).map(key => [key, data[key]]));
}

export function sharedTablePatch(tableRow) {
    if (!tableRow) return {};
    return Object.fromEntries(['pickupLocation', 'endTime', 'transportTime'].filter(key => owns(tableRow, key)).map(key => [key, tableRow[key] || '']));
}

export function communicationConflict(details) {
    return Object.assign(new Error('保存済みの通信本文が変わっています。両方の内容を確認して選択してください。'), {
        code: 'communication-conflict', details
    });
}

// The transaction checks BOTH copies, archives all alternatives, then updates
// only explicit fields. A conflict archives evidence without updating either body.
export function createCommunicationWriter({ transact, reportRef, sharedRef, historyRef, id, now }) {
    return async ({ reportId, childId, date, officeId, patch, baseD, baseSharedD, authorId, alternatives = [] }) => {
        if (!authorId) throw Object.assign(new Error('ログインしてください。'), { code: 'unauthenticated' });
        const changesBody = owns(patch, 'D');
        if (changesBody && typeof patch.D !== 'string') throw new Error('通信本文の形式を確認してください。');
        if (changesBody && typeof baseD !== 'string') throw new Error('通信本文の保存元を確認できないため保存を中止しました。');
        const eventId = id();
        const timestamp = now();
        const outcome = await transact(async transaction => {
            const report = reportRef(reportId);
            const reportSnapshot = await transaction.get(report);
            const stored = reportSnapshot.exists() ? reportSnapshot.data().results?.[childId] || {} : {};
            const shared = sharedRef(childId, date);
            const needsShared = changesBody || owns(patch, 'futurePlan');
            const sharedSnapshot = needsShared ? await transaction.get(shared) : null;
            const reportD = stored.D || '';
            const sharedD = sharedSnapshot?.exists() ? sharedSnapshot.data().tree_comm_text ?? null : null;
            const details = { date, officeId: officeId || '', childId, localD: patch.D, reportD, sharedD, baseD };
            const conflict = changesBody && (reportD !== baseD ||
                (sharedD !== null && sharedD !== (baseSharedD === undefined ? baseD : baseSharedD)));
            if (changesBody) {
                transaction.set(historyRef(reportId, eventId), {
                    reportId, childId, date, officeId: officeId || '', authorId, timestamp,
                    kind: conflict ? 'conflict' : 'saved',
                    previousReportD: reportD, previousSharedD: sharedD,
                    proposedD: patch.D, baseD,
                    alternatives: alternatives.filter(value => typeof value === 'string')
                });
            }
            if (conflict) return { status: 'conflict', details };
            transaction.set(report, {
                results: { [childId]: patch }, updatedAt: timestamp
            }, { merge: true });
            const sharedPatch = {};
            if (changesBody) sharedPatch.tree_comm_text = patch.D;
            if (owns(patch, 'futurePlan')) sharedPatch.future_plan = patch.futurePlan;
            if (Object.keys(sharedPatch).length) transaction.set(shared, {
                ...sharedPatch, updatedAt: timestamp
            }, { merge: true });
            return { status: 'OK', result: { ...stored, ...patch } };
        });
        if (outcome.status === 'conflict') throw communicationConflict(outcome.details);
        return outcome;
    };
}

// Browser-side alternatives survive closing the editor and selecting either copy.
export function keepConflictAlternatives(storage, scope, texts, timestamp = Date.now()) {
    const key = `tree_conflict_versions_v1_${scope}`;
    const existing = JSON.parse(storage.getItem(key) || '[]');
    if (!Array.isArray(existing)) throw new Error('保持済みの本文を確認できないため、選択保存を中止しました。');
    const versions = existing;
    for (const text of texts) {
        if (typeof text === 'string' && !versions.some(version => version.text === text)) versions.push({ text, timestamp });
    }
    storage.setItem(key, JSON.stringify(versions));
    return versions;
}
