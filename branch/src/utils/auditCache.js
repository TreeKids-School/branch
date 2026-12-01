let connection;
function openCache() {
    if (!connection) connection = new Promise((resolve, reject) => {
        const request = indexedDB.open('tree-monthly-audit-v1', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('snapshots');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('端末キャッシュを開けません。'));
    }).catch(error => { connection = null; throw error; });
    return connection;
}
export const auditCache = {
    async get(key) {
        const db = await openCache();
        return new Promise((resolve, reject) => {
            const request = db.transaction('snapshots', 'readonly').objectStore('snapshots').get(key);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    },
    async set(key, value) {
        const db = await openCache();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction('snapshots', 'readwrite');
            transaction.objectStore('snapshots').put(value, key);
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error || new Error('キャッシュ保存を中止しました。'));
        });
    }
};
