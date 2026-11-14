import test from 'node:test';
import assert from 'node:assert/strict';
import { createEditLockStore, foreignLock, lockErrorMessage, LOCK_TTL_MS } from './editLocks.js';

function fixture(records = {}) {
    let time = 1000;
    const writes = [];
    const store = createEditLockStore({
        now: () => time,
        reportRef: id => id,
        fieldPath: id => ['activeLocks', id],
        deleteValue: () => 'DELETE',
        transact: async callback => callback({
            get: async id => ({ exists: () => !!records[id], data: () => records[id] }),
            set: (id, data, options) => {
                writes.push({ id, data, options });
                records[id] = { ...records[id], activeLocks: { ...records[id]?.activeLocks, ...data.activeLocks } };
            },
            update: (id, path, value) => {
                writes.push({ id, path, value });
                delete records[id].activeLocks[path[1]];
            }
        })
    });
    return { store, records, writes, advance: ms => { time += ms; } };
}

const me = { uid: 'me', email: 'me@example.test' };
const other = { userId: 'other', userName: '別スタッフ', expiresAt: 2000 };

test('active foreign lease blocks both editors without changing any record', async () => {
    const f = fixture({ day: { activeLocks: { child: other } } });
    assert.deepEqual(await f.store.acquire('day', 'child', me, '自分'), { status: 'busy', owner: other });
    assert.equal(f.writes.length, 0);
});

test('expired lease permits editing; unrelated child locks and imported records survive', async () => {
    const f = fixture({ day: { activeLocks: { child: other, sibling: other }, children: [{ id: 'child' }], messages: { child: ['既存メモ'] } } });
    f.advance(1001);
    assert.equal((await f.store.acquire('day', 'child', me, '自分')).status, 'acquired');
    assert.equal(f.records.day.activeLocks.sibling.userId, 'other');
    assert.deepEqual(f.records.day.messages.child, ['既存メモ']);
    assert.deepEqual(f.records.day.children, [{ id: 'child' }]);
    assert.equal(f.records.day.activeLocks.child.expiresAt, 2001 + LOCK_TTL_MS);
    assert.deepEqual(f.writes[0].options, { merge: true });
});

test('same user can renew a lease', async () => {
    const f = fixture();
    await f.store.acquire('day', 'child', me, '自分');
    f.advance(120000);
    assert.equal((await f.store.acquire('day', 'child', me, '自分')).status, 'acquired');
    assert.equal(f.records.day.activeLocks.child.expiresAt, 121000 + LOCK_TTL_MS);
});

test('release never deletes another user lease, including after reassignment', async () => {
    const f = fixture();
    await f.store.acquire('day', 'child', me, '自分');
    f.records.day.activeLocks.child = other;
    await f.store.release('day', 'child', me.uid);
    assert.deepEqual(f.records.day.activeLocks.child, other);
    assert.equal(f.writes.length, 1);
});

test('release targets original day/office and handles child IDs containing dots', async () => {
    const f = fixture({ original: { activeLocks: { 'child.id': { userId: me.uid } } }, next: { activeLocks: { 'child.id': other } } });
    await f.store.release('original', 'child.id', me.uid);
    assert.equal(f.records.original.activeLocks['child.id'], undefined);
    assert.deepEqual(f.records.next.activeLocks['child.id'], other);
    assert.deepEqual(f.writes[0].path, ['activeLocks', 'child.id']);
});

test('missing reports are safe to release', async () => {
    const f = fixture();
    await f.store.release('missing', 'child', me.uid);
    assert.equal(f.writes.length, 0);
});

test('connection errors remain errors instead of being reported as another editor', async () => {
    const error = Object.assign(new Error('offline'), { code: 'unavailable' });
    const store = createEditLockStore({ transact: async () => { throw error; } });
    await assert.rejects(store.acquire('day', 'child', me, '自分'), error);
    assert.match(lockErrorMessage(error), /接続できません/);
    assert.match(lockErrorMessage({ code: 'resource-exhausted' }), /利用上限/);
    assert.match(lockErrorMessage({ code: 'firestore/resource-exhausted' }), /利用上限/);
    for (const code of ['permission-denied', 'unauthenticated', 'office-required', 'unknown']) {
        assert.doesNotMatch(lockErrorMessage({ code }), /他ユーザー/);
    }
});

test('leases become usable at expiry even without an updated server snapshot', () => {
    assert.equal(foreignLock(other, me.uid, 1999), other);
    assert.equal(foreignLock(other, me.uid, 2000), null);
    assert.equal(foreignLock(other, 'other', 1999), null);
});
