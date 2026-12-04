// Restore text and its editing revision together. A newer saved plan must
// never become the baseline of an older local draft merely by reopening it.
export function restoreFuturePlanDraft(draft, storedText, storedRevision) {
    if (typeof draft?.futurePlan !== 'string' || draft.futurePlan === storedText ||
        draft.futurePlan === draft.baseFuturePlan) return null;
    const revision = Number.isSafeInteger(draft.expectedRevision) && draft.expectedRevision >= 0 ? draft.expectedRevision : 0;
    return { text: draft.futurePlan, base: draft.baseFuturePlan ?? '', revision,
        needsReview: draft.baseFuturePlan !== storedText || revision !== storedRevision };
}
