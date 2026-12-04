import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway, scopeKey } from './core.mjs';
import { createLocalRepository } from './localRepository.mjs';
import { createEditorSession } from './client.mjs';
import { diaryAdapter, documentsAdapter } from './adapters.mjs';
import { createFirestoreRepository } from './firestoreRepository.mjs';

const scope = { officeId: 'office', childId: 'child', date: '2026-12-01' };
const principal = { id: 'staff', offices: ['office'] };
const base = { scope, revision: 1, fields: { body: '最初の本文です。', futurePlan: '次の予定', transportTime: '14:30', resultInfo: '療育結果' } };
function fixture(options = {}) {
    const repository = createLocalRepository({ seed: [[scopeKey(scope), structuredClone(base)]], ...options });
    const gateway = createGateway(repository, { now: () => '2026-12-01T00:00:00Z' });
    let sequence = 0;
    const command = (patch, revision = 1, app = 'diary') => ({ scope, patch, expectedRevision: revision, requestId: `request_${++sequence}`, app });
    const transport = { read: address => gateway.read(address, principal), save: request => gateway.execute(request, principal) };
    const session = app => createEditorSession({ scope, app, transport, requestId: () => `session_${++sequence}` });
    return { repository, gateway, command, transport, session };
}

test('both apps use the same canonical record and update only the fields they changed', async () => {
    const f = fixture(), diary = f.session('diary'), documents = f.session('documents');
    await diary.load(); await documents.load();
    const doc = documentsAdapter(documents);
    doc.editContent({ resultInfo: '結果だけ変更' }); await doc.save();
    const current = await f.gateway.read(scope, principal);
    assert.equal(current.revision, 2);
    assert.equal(current.fields.body, base.fields.body);
    assert.equal(current.fields.transportTime, '14:30');
    assert.equal(current.fields.resultInfo, '結果だけ変更');
    const snapshot = await f.repository.snapshot();
    assert.deepEqual(snapshot.history[scopeKey(scope)][0].changed, ['resultInfo']);
    assert.equal(Object.keys(snapshot.records).length, 1);
});

test('two simultaneous edits with the same revision cannot both succeed', async () => {
    const f = fixture();
    const outcomes = await Promise.allSettled([f.gateway.execute(f.command({ body: '日誌の本文' }), principal), f.gateway.execute(f.command({ body: '書類の本文' }, 1, 'documents'), principal)]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(result => result.status === 'rejected').reason.code, 'revision-conflict');
    assert.equal((await f.repository.snapshot()).history[scopeKey(scope)].length, 1);
});

test('the entire local monthly report, unknown fields, wrong types, date errors and missing revisions are rejected', async () => {
    const f = fixture();
    for (const patch of [{ results: {} }, { body: 123 }, { supportContent: ['valid', 1] }, {}]) await assert.rejects(f.gateway.execute(f.command(patch), principal), { code: 'invalid-patch' });
    await assert.rejects(f.gateway.execute({ ...f.command({ body: 'x' }), expectedRevision: undefined }, principal), { code: 'invalid-command' });
    assert.throws(() => scopeKey({ ...scope, date: '2026-02-30' }), { code: 'invalid-scope' });
    await assert.rejects(f.gateway.execute({ ...f.command({ body: 'x' }), authorId: 'forged' }, principal), { code: 'invalid-command' });
    assert.equal((await f.repository.snapshot()).history[scopeKey(scope)], undefined);
});

test('changing to another office or child cannot use this office permission or the old editor context', async () => {
    const f = fixture();
    await assert.rejects(f.gateway.read({ ...scope, officeId: 'another' }, principal), { code: 'permission-denied' });
    const diary = f.session('diary'); await diary.load();
    await assert.rejects(diaryAdapter(diary).saveTree('other', { D: 'wrong child' }, { date: scope.date, officeId: scope.officeId }), { code: 'scope-changed' });
    await assert.rejects(diaryAdapter(diary).saveTree(scope.childId, { D: 'wrong day' }, { date: '2026-12-02', officeId: scope.officeId }), { code: 'scope-changed' });
});

test('the same receipt is idempotent after a lost response; a different payload cannot reuse it', async () => {
    const f = fixture(), command = f.command({ body: '更新した本文' });
    const first = await f.gateway.execute(command, principal);
    assert.deepEqual(await f.gateway.execute(command, principal), first);
    await assert.rejects(f.gateway.execute({ ...command, patch: { body: '別内容' } }, principal), { code: 'request-id-reused' });
    assert.equal((await f.repository.snapshot()).history[scopeKey(scope)].length, 1);
});

test('archive or durable-storage failure cannot commit part of a save', async () => {
    const f = fixture({ persist: async () => { throw new Error('disk full'); } });
    await assert.rejects(f.gateway.execute(f.command({ body: 'new' }), principal), /disk full/);
    const snapshot = await f.repository.snapshot();
    assert.equal(snapshot.records[scopeKey(scope)].revision, 1);
    assert.deepEqual(snapshot.history, {});
    assert.deepEqual(snapshot.receipts, {});
});

test('conflict keeps a draft and both original copies; explicit resolution changes only the local edit', async () => {
    const f = fixture(), a = f.session('diary'), b = f.session('documents');
    await a.load(); await b.load();
    a.edit({ body: '日誌の下書き' }); b.edit({ resultInfo: '別アプリの新しい結果' }); await b.save();
    await assert.rejects(a.save(), { code: 'revision-conflict' });
    assert.equal(a.view().draft.body, '日誌の下書き');
    assert.equal(a.view().conflict.fields.resultInfo, '別アプリの新しい結果');
    a.resolveKeepDraft(); await a.save();
    const current = await f.gateway.read(scope, principal);
    assert.equal(current.fields.resultInfo, '別アプリの新しい結果');
    assert.equal(current.fields.body, '日誌の下書き');
    assert.ok(a.view().alternatives.length >= 2);
});

test('incoming updates never replace an unsaved draft, including typing during a pending save', async () => {
    const f = fixture(), session = f.session('diary'); await session.load();
    session.edit({ body: '下書き' });
    session.acceptLatest({ ...base, revision: 2, fields: { ...base.fields, body: '別の本文' } });
    assert.equal(session.view().draft.body, '下書き');
    assert.equal(session.view().conflict.revision, 2);
    const clean = f.session('documents'); await clean.load();
    clean.acceptLatest({ ...base, revision: 2, fields: { ...base.fields, body: '新本文' } });
    assert.equal(clean.view().draft.body, '新本文');
});

test('typing while a save waits is retained after its acknowledgment', async () => {
    const f = fixture(); let finish;
    const session = createEditorSession({ scope, app: 'diary', requestId: () => 'pending_save', transport: { ...f.transport,
        save: command => new Promise(resolve => { finish = async () => resolve(await f.transport.save(command)); }) } });
    await session.load(); session.edit({ body: '送信済み' });
    const saving = session.save(); session.edit({ body: '送信後の追加入力' });
    await finish(); await saving;
    assert.equal(session.view().draft.body, '送信後の追加入力');
    assert.equal(session.view().base.fields.body, '送信済み');
    assert.equal(session.view().dirty, true);
});

test('failed response retains receipt ID and safely retries even after reload', async () => {
    const f = fixture(), saved = new Map(); let fail = true;
    const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
    const transport = { ...f.transport, save: async command => { const value = await f.transport.save(command); if (fail) { fail = false; throw new Error('response lost'); } return value; } };
    const session = createEditorSession({ scope, app: 'diary', storage, transport, requestId: () => 'retry_save' });
    await session.load(); session.edit({ body: '再送する本文' }); await assert.rejects(session.save(), /response lost/);
    const reloaded = createEditorSession({ scope, app: 'diary', storage, transport, requestId: () => assert.fail('Must reuse saved receipt ID') });
    await reloaded.load(); await reloaded.save();
    assert.equal(reloaded.view().base.revision, 2);
    assert.equal((await f.repository.snapshot()).history[scopeKey(scope)].length, 1);
});

test('local storage failure prevents every send, including retry', async () => {
    const f = fixture(); let failed = false, sends = 0;
    const storage = { getItem: () => null, setItem: () => { if (failed) throw new Error('storage full'); } };
    const session = createEditorSession({ scope, app: 'diary', storage, requestId: () => 'local_backup', transport: { ...f.transport, save: async command => { sends++; return f.transport.save(command); } } });
    await session.load(); session.edit({ body: '入力' }); failed = true;
    await assert.rejects(session.save(), /storage full/); await assert.rejects(session.save(), /storage full/);
    assert.equal(sends, 0);
});

test('the diary adapter exposes saved state, never unsaved typing as a saved acknowledgment', async () => {
    const f = fixture(), session = f.session('diary'); await session.load(); session.edit({ body: 'まだ未保存' });
    const adapter = diaryAdapter(session);
    assert.equal(adapter.result().D, base.fields.body);
    await adapter.saveTable({ transportTime: '15:00' });
    assert.equal(adapter.result().__revision, 2);
    assert.equal((await f.gateway.read(scope, principal)).fields.body, base.fields.body);
    assert.equal(session.view().draft.body, 'まだ未保存');
    assert.equal(session.view().dirty, true);
});

test('server-side Firestore adapter stages all writes after reads and archives plus receipts atomically', async () => {
    const records = new Map([['communicationRecords/'+scopeKey(scope), base]]), log = [];
    const ref = path => ({ path, collection: name => ({ doc: id => ref(`${path}/${name}/${id}`) }) });
    const db = { collection: name => ({ doc: id => ref(`${name}/${id}`) }), runTransaction: work => work({
        get: async item => { log.push('read'); return { exists: records.has(item.path), data: () => records.get(item.path) }; },
        set: (item, value) => { log.push('write'); records.set(item.path, value); }, create: (item, value) => { log.push('write'); assert.equal(records.has(item.path), false); records.set(item.path, value); }
    }) };
    const gateway = createGateway(createFirestoreRepository({ db, checkAccess: () => {} }));
    await gateway.execute({ scope, app: 'diary', expectedRevision: 1, requestId: 'server_atomic', patch: { body: '新本文' } }, principal);
    assert.deepEqual(log, ['read', 'read', 'write', 'write', 'write']);
    assert.equal(records.get('communicationRecords/'+scopeKey(scope)).revision, 2);
});

test('unchanged fields do not advance revision or generate a body history event', async () => {
    const f = fixture();
    await f.gateway.execute(f.command({ body: base.fields.body }), principal);
    assert.equal((await f.gateway.read(scope, principal)).revision, 1);
    assert.deepEqual((await f.repository.snapshot()).history, {});
});

test('a disposed editor cannot save or apply a late notification to another scope', async () => {
    const f = fixture(), session = f.session('diary'); await session.load(); session.edit({ body: 'old scope typing' }); session.dispose();
    await assert.rejects(session.save(), { code: 'editor-not-ready' });
    session.acceptLatest({ ...base, scope: { ...scope, date: '2026-12-02' }, revision: 20 });
    assert.equal(session.view().scope.date, scope.date);
    assert.equal(session.view().draft.body, 'old scope typing');
    assert.equal((await f.repository.snapshot()).history[scopeKey(scope)], undefined);
});

test('anonymous and read-only principals cannot mutate canonical records', async () => {
    const f = fixture();
    await assert.rejects(f.gateway.read(scope, {}), { code: 'permission-denied' });
    await assert.rejects(f.gateway.execute(f.command({ body: 'x' }), { ...principal, readOnly: true }), { code: 'permission-denied' });
    assert.equal((await f.gateway.read(scope, principal)).revision, 1);
});

test('newer notifications are not downgraded by a late acknowledgment or an older notification', async () => {
    const f = fixture(); let finish;
    const session = createEditorSession({ scope, app: 'diary', requestId: () => 'late_receipt', transport: { ...f.transport,
        save: command => new Promise(resolve => { finish = async () => resolve(await f.transport.save(command)); }) } });
    await session.load(); session.edit({ body: 'submitted' });
    const saving = session.save();
    session.acceptLatest({ ...base, revision: 4, fields: { ...base.fields, body: 'latest fourth version' } });
    session.acceptLatest({ ...base, revision: 3, fields: { ...base.fields, body: 'older third version' } });
    assert.equal(session.view().conflict.revision, 4);
    await finish(); await saving;
    assert.equal(session.view().base.revision, 4);
    assert.equal(session.view().draft.body, 'latest fourth version');
});

test('receipts and histories survive repository restart, so delayed retries remain idempotent', async () => {
    const f = fixture(), command = f.command({ body: 'persistent' });
    await f.gateway.execute(command, principal);
    const restarted = createLocalRepository(); restarted.restore(await f.repository.snapshot());
    await createGateway(restarted).execute(command, principal);
    assert.equal((await restarted.snapshot()).history[scopeKey(scope)].length, 1);
});

test('a remote future-plan change does not project over the diary future-plan draft before resolution', async () => {
    const f = fixture(), session = f.session('diary'); await session.load();
    session.edit({ futurePlan: '自分の予定下書き' });
    session.acceptLatest({ ...base, revision: 2, fields: { ...base.fields, futurePlan: '別アプリの予定' } });
    assert.equal(diaryAdapter(session).result().futurePlan, base.fields.futurePlan);
    assert.equal(session.view().draft.futurePlan, '自分の予定下書き');
    assert.equal(session.view().conflict.fields.futurePlan, '別アプリの予定');
    session.resolveKeepDraft();
    assert.equal(session.view().draft.futurePlan, '自分の予定下書き');
    assert.equal(session.view().base.fields.futurePlan, '別アプリの予定');
});
