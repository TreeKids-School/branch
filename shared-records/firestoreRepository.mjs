// Server-side adapter for the same gateway contract. No credentials or SDK are
// loaded here. Production use requires an authenticated API and a supplied
// Admin Firestore instance; the local preview never imports this adapter.
export function createFirestoreRepository({ db, checkAccess }) {
    if (!db?.runTransaction || typeof checkAccess !== 'function') throw new Error('Server-side transaction and authorization are required');
    const recordRef = key => db.collection('communicationRecords').doc(key);
    const receiptRef = id => db.collection('communicationOperations').doc(id);
    return {
        authorize: checkAccess,
        async read(key) { const snapshot = await recordRef(key).get(); return snapshot.exists ? snapshot.data() : null; },
        atomic(work) {
            return db.runTransaction(async transaction => {
                const writes = [];
                const result = await work({
                    record: async key => { const snapshot = await transaction.get(recordRef(key)); return snapshot.exists ? snapshot.data() : null; },
                    receipt: async id => { const snapshot = await transaction.get(receiptRef(id)); return snapshot.exists ? snapshot.data() : null; },
                    write: async (key, value) => writes.push(() => transaction.set(recordRef(key), value)),
                    history: async (key, event) => writes.push(() => transaction.create(recordRef(key).collection('versions').doc(event.requestId), event)),
                    remember: async (id, receipt) => writes.push(() => transaction.create(receiptRef(id), receipt))
                });
                // Reads finish before any transaction write, including retries.
                for (const write of writes) write();
                return result;
            });
        }
    };
}
