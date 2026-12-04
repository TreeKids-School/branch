import test from 'node:test';
import assert from 'node:assert/strict';
import { createClinicalRuntime } from './clinicalRuntime.mjs';
import * as sdk from '../local-shared/firestoreMemorySdk.mjs';

const scope = { officeId: 'demo-office', childId: 'demo-child', date: '2026-12-01' };
const path = 'communicationRecords/demo-office~demo-child~2026-12-01';
const report = sdk.doc(sdk.firestore, 'reports', 'demo-office_2026-12-01');
const storage = () => { const values = new Map(); return { getItem: id => values.get(id) || null, setItem: (id, value) => values.set(id, value), removeItem: id => values.delete(id) }; };
const make = (app, conflicts = []) => createClinicalRuntime(sdk, { db: sdk.firestore, auth: sdk.auth, app, storage: storage(), onConflict: value => conflicts.push(value) });

test('the offline SDK runs both actual common runtimes on one canonical record with exact-field writes', async () => {
    const diary = make('diary'), documents = make('documents');
    const before = sdk.inspectLocalDatabase();
    const display = await diary.getDoc(report); await documents.getDoc(report);
    assert.equal(display.data().results['demo-child'].D, before[path].fields.body);
    assert.deepEqual(sdk.inspectLocalDatabase(), before, 'opening either app must not write or migrate');
    await documents.saveShared(scope, { body: '書類側から変更した通信' }, before[path].revision);
    const after = sdk.inspectLocalDatabase();
    assert.equal(after[path].fields.body, '書類側から変更した通信');
    assert.deepEqual(after[report.path], before[report.path], 'legacy report body is not another save target');
    const history = Object.entries(after).find(([key]) => key.startsWith(path + '/versions/'))[1];
    assert.deepEqual(history.changed, ['body']); assert.equal(history.app, 'documents');
});

test('a second app with an older editing revision stops and retains its draft', async () => {
    const conflicts = [], diary = make('diary', conflicts), documents = make('documents');
    await diary.getDoc(report); await documents.getDoc(report);
    const baseline = diary.baseRevision(scope);
    await documents.saveShared(scope, { body: '別の画面でさらに変更' }, baseline);
    await assert.rejects(diary.saveShared(scope, { body: '古い画面からの下書き' }, baseline), { code: 'clinical-conflict' });
    assert.equal(sdk.inspectLocalDatabase()[path].fields.body, '別の画面でさらに変更');
    assert.equal(conflicts[0].details.draft.body, '古い画面からの下書き');
    assert.equal(conflicts[0].details.latest.fields.body, '別の画面でさらに変更');
});

test('real lease acquisition/release does not advance the body revision or leave another copy', async () => {
    const diary = make('diary'); await diary.getDoc(report);
    const revision = sdk.inspectLocalDatabase()[path].revision;
    await diary.transact(async tx => { const value = await tx.get(report); assert.ok(value.exists()); tx.set(report, { activeLocks: { 'demo-child': { userId: sdk.auth.currentUser.uid, expiresAt: 1000 } } }, { merge: true }); });
    await diary.transact(async tx => { const value = await tx.get(report); assert.equal(value.data().activeLocks['demo-child'].userId, sdk.auth.currentUser.uid); tx.update(report, new sdk.FieldPath('activeLocks', 'demo-child'), sdk.deleteField()); });
    assert.equal(sdk.inspectLocalDatabase()[report.path].activeLocks['demo-child'], undefined);
    assert.equal(sdk.inspectLocalDatabase()[path].revision, revision);
    // Reopening uses a new lease, not the stale expiresAt cached when the
    // editor originally loaded the report.
    await diary.transact(async tx => { const value = await tx.get(report); assert.equal(value.data().activeLocks['demo-child'], undefined); tx.set(report, { activeLocks: { 'demo-child': { userId: sdk.auth.currentUser.uid, expiresAt: 2000 } } }, { merge: true }); });
    assert.equal(sdk.inspectLocalDatabase()[report.path].activeLocks['demo-child'].expiresAt, 2000);
    assert.equal(sdk.inspectLocalDatabase()[path].revision, revision);
});

test('history reads use a canonical month without importing a legacy body', async () => {
    const runtime = make('diary');
    const snapshot = await runtime.getDocs(sdk.query(sdk.collection(sdk.firestore, 'communicationRecords'), sdk.where('officeId', '==', 'demo-office'), sdk.where('month', '==', '2026-12')));
    assert.equal(snapshot.docs.length, 1); assert.equal(snapshot.docs[0].data().fields.body, sdk.inspectLocalDatabase()[path].fields.body);
});

test('an older notification cannot roll back the saved view or overwrite a newer baseline', async () => {
    const runtime = make('diary'); await runtime.getDoc(report);
    const current = runtime.record(scope);
    runtime.ingest([{ ...current, revision: current.revision + 1, fields: { ...current.fields, body: '新しい通知' } }]);
    runtime.ingest([current]);
    assert.equal(runtime.record(scope).fields.body, '新しい通知');
});
