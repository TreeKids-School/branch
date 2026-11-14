export const LOCK_TTL_MS = 5 * 60 * 1000;

export function foreignLock(lock, userId, now = Date.now()) {
    return lock && lock.expiresAt > now && lock.userId !== userId ? lock : null;
}

export function lockErrorMessage(error) {
    const code = String(error?.code || '').replace('firestore/', '');
    if (code === 'unauthenticated') return 'ログインの有効期限が切れています。再ログインしてください。';
    if (code === 'permission-denied') return '編集権限を確認できません。ログイン状態とアクセス権限を確認してください。';
    if (code === 'resource-exhausted') return 'データベースの利用上限に達したため開けません。上限の回復後に再度お試しください。管理者はFirebaseの使用状況を確認してください。';
    if (code === 'office-required') return '事業所を選択してから開いてください。';
    if (code === 'unavailable' || code === 'deadline-exceeded') return 'サーバーに接続できません。通信状態を確認して、もう一度開いてください。';
    return '編集の開始に失敗しました。もう一度お試しください。';
}

// Dependencies are injected so transactions can be checked without touching live records.
export function createEditLockStore({ transact, reportRef, fieldPath, deleteValue, now = Date.now }) {
    return {
        acquire: (reportId, childId, user, userName) => transact(async transaction => {
            const ref = reportRef(reportId);
            const snapshot = await transaction.get(ref);
            const lock = snapshot.exists() ? snapshot.data().activeLocks?.[childId] : null;
            const owner = foreignLock(lock, user.uid, now());
            if (owner) return { status: 'busy', owner };
            const newLock = {
                userId: user.uid,
                userEmail: user.email || '',
                userName,
                expiresAt: now() + LOCK_TTL_MS
            };
            transaction.set(ref, { activeLocks: { [childId]: newLock } }, { merge: true });
            return { status: 'acquired' };
        }),
        release: (reportId, childId, userId) => transact(async transaction => {
            const ref = reportRef(reportId);
            const snapshot = await transaction.get(ref);
            if (!snapshot.exists() || snapshot.data().activeLocks?.[childId]?.userId !== userId) return;
            transaction.update(ref, fieldPath(childId), deleteValue());
        })
    };
}
