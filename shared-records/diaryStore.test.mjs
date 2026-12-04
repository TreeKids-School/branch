import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiaryStore } from './diaryStore.mjs';
import { createGateway, scopeKey } from './core.mjs';
import { createLocalRepository } from './localRepository.mjs';

const scope = { officeId: 'office', childId: 'child', date: '2026-12-01' };
function fixture() {
    let sequence = 0, receive;
    const seed = { scope, revision: 1, fields: { body: '正本の本文', transportTime: '14:30', endTime: '17:00' } };
    const repository = createLocalRepository({ seed: [[scopeKey(scope), seed]] }), gateway = createGateway(repository), principal = { id: 'staff', offices: ['office'] };
    const saves = [], metaSaves = [];
    let report = { children: [{ id: 'child' }], results: { child: { D: '旧保存先に残った本文' } }, dailyTable: { child: { transportTime: '10:00', assignedStaff: '担当A' } }, messages: {} };
    const transport = { read: address => gateway.read(address, principal), save: request => { saves.push(request); return gateway.execute(request, principal); }, watch: (address, callback) => { receive = callback; return () => { receive = null; }; } };
    const metadata = { call: async p => { if (p.action === 'getReport') return structuredClone(report); metaSaves.push(p); return { status: 'OK' }; } };
    const store = createDiaryStore({ transport, metadata, requestId: () => `diary_store_${++sequence}` });
    const external = async patch => gateway.execute({ scope, app: 'documents', patch, requestId: `documents_${++sequence}`, expectedRevision: (await gateway.read(scope, principal)).revision }, principal);
    return { store, repository, gateway, principal, saves, metaSaves, external, notify: value => receive?.(value) };
}
const payload = (action, extra = {}) => ({ action, ...scope, ...extra });

test('the original diary storage contract projects canonical data instead of legacy copies and refuses implicit saves before loading', async () => {
    const f = fixture();
    await assert.rejects(f.store.call(payload('saveChildResultPatch', { patch: { D: '未読込の保存' } })), { code: 'editor-not-ready' });
    const report = await f.store.call(payload('getReport'));
    assert.equal(report.results.child.D, '正本の本文'); assert.equal(report.dailyTable.child.transportTime, '14:30');
    assert.equal(report.dailyTable.child.assignedStaff, '担当A'); assert.equal(f.saves.length, 0);
});

test('changing time uses the explicit operation and never includes a stale body or another stale table field', async () => {
    const f = fixture(); await f.store.call(payload('getReport'));
    await f.store.call(payload('updateDailyReportChildData', { tableRow: { transportTime: '15:00', endTime: '09:00' }, tablePatch: { transportTime: '15:00' } }));
    assert.deepEqual(f.saves[0].patch, { transportTime: '15:00' });
    const value = await f.gateway.read(scope, f.principal);
    assert.equal(value.fields.body, '正本の本文'); assert.equal(value.fields.endTime, '17:00');
    await assert.rejects(f.store.call(payload('updateDailyReportChildData', { tableRow: { transportTime: '16:00' } })), { code: 'unsupported-local-operation' });
});

test('ordinary report metadata and old mirror calls cannot write another communication or time copy', async () => {
    const f = fixture(); await f.store.call(payload('getReport'));
    await f.store.call(payload('saveReport', { data: { children: [{ id: 'child' }], dailyTable: { child: { transportTime: '08:00', assignedStaff: 'B' } } } }));
    assert.deepEqual(f.metaSaves[0].data.dailyTable.child, { assignedStaff: 'B' });
    await f.store.call(payload('saveIndividualTreeComm', { data: { name: '児童', transportTime: '09:00' } }));
    assert.equal(f.saves.length, 0); assert.equal(f.metaSaves.length, 1);
    await assert.rejects(f.store.call(payload('saveReport', { data: { results: { child: { D: '全体保存' } } } })), { code: 'unsupported-local-operation' });
    await assert.rejects(f.store.call(payload('saveIndividualTreeComm', { data: { tree_comm_text: '旧経路' } })), { code: 'unsupported-local-operation' });
});

test('typing is registered before a remote notification so the new body cannot silently become the draft baseline', async () => {
    const f = fixture(); let first;
    const initial = new Promise(resolve => { first = resolve; });
    const stop = f.store.watchReport(scope.date, scope.officeId, value => first(value)); await initial;
    f.store.trackDraft('child', { D: '入力中の下書き' }, scope);
    f.notify(await f.external({ body: '書類側の新しい本文' }));
    await assert.rejects(f.store.call(payload('saveChildResultPatch', { patch: { D: '入力中の下書き' } })), { code: 'communication-conflict' });
    assert.equal((await f.gateway.read(scope, f.principal)).fields.body, '書類側の新しい本文');
    const result = await f.store.call(payload('saveChildResultPatch', { patch: { D: '明示的に選んだ下書き' }, alternatives: ['入力中の下書き', '書類側の新しい本文'] }));
    assert.equal(result.result.D, '明示的に選んだ下書き'); stop();
});

test('a late report callback is suppressed after changing the viewed date', async () => {
    const f = fixture(); let count = 0;
    const stop = f.store.watchReport(scope.date, scope.officeId, () => count++); stop();
    await new Promise(resolve => setImmediate(resolve)); assert.equal(count, 0);
});

test('a time edit during a pending body save is submitted separately and is not falsely acknowledged as saved', async () => {
    const repository = createLocalRepository(), gateway = createGateway(repository), principal = { id: 'staff', offices: ['office'] };
    const commands = []; let release, started;
    const requestStarted = new Promise(resolve => { started = resolve; });
    let sequence = 0;
    const transport = {
        read: address => gateway.read(address, principal),
        save: async command => { commands.push(command); if (commands.length === 1) { started(); await new Promise(resolve => { release = resolve; }); } return gateway.execute(command, principal); }
    };
    const store = createDiaryStore({ transport, requestId: () => `concurrent_${++sequence}`, metadata: { call: async () => ({ children: [{ id: 'child' }] }) } });
    await store.call(payload('getReport'));
    store.trackDraft('child', { D: '保存中の通信' }, scope);
    const bodySave = store.call(payload('saveChildResultPatch', { patch: { D: '保存中の通信' } }));
    await requestStarted;
    const timeSave = store.call(payload('updateDailyReportChildData', { tableRow: { transportTime: '15:30' }, tablePatch: { transportTime: '15:30' } }));
    release(); await Promise.all([bodySave, timeSave]);
    assert.deepEqual(commands.map(command => command.patch), [{ body: '保存中の通信' }, { transportTime: '15:30' }]);
    assert.equal((await gateway.read(scope, principal)).fields.transportTime, '15:30');
    assert.equal((await repository.snapshot()).history[scopeKey(scope)].length, 2);
});
