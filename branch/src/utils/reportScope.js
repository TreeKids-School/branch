export function localDateString(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function reportScopeKey(date, officeId, userId) {
    return JSON.stringify([date, officeId || '', userId || '']);
}

// Tokens distinguish A -> B -> A from a continuously open A, including late callbacks.
export function createReportBoundary() {
    let token;
    return {
        select(key) {
            if (token?.key !== key) token = { key };
            return token;
        },
        isCurrent(candidate) { return candidate === token; }
    };
}

export function assertReportWritable(boundary, token, loadedToken) {
    if (!boundary.isCurrent(token) || token !== loadedToken) {
        throw Object.assign(new Error('日付または事業所が切り替わったため保存を中止しました。元の日付の下書きから再開してください。'), { code: 'report-context-changed' });
    }
}

export function appendConfirmedMessage(previous, childId, message, boundary, token) {
    if (!boundary.isCurrent(token)) return previous;
    const current = previous[childId] || [];
    return current.some(item => item.id === message.id) ? previous :
        { ...previous, [childId]: [...current, message] };
}

export function draftScopeKey(date, officeId, childId) {
    return JSON.stringify([date, officeId || '', childId || '']);
}

export function draftStorageKey(date, officeId, childId) {
    return `tree_draft_v2_${draftScopeKey(date, officeId, childId)}`;
}

export function treeDraftConflicts(draft, storedText) {
    if (typeof draft?.D !== 'string' || draft.D === storedText) return false;
    // Unversioned drafts have no trustworthy baseline and need explicit review.
    return draft.baseD === undefined || draft.baseD !== storedText;
}
