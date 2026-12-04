import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway, scopeKey } from './core.mjs';
import { createLocalRepository } from './localRepository.mjs';
import { createMonthEditor } from './monthEditor.mjs';
import { createEditorSession } from './client.mjs';

const selection = { officeId: 'office', childId: 'child', month: '2026-11' };
const principal = { id: 'staff', offices: ['office'] };
function fixture(options = {}) {
    const seed = Array.from({ length: 12 }, (_, index) => {
        const date = `2026-11-${String(index + 1).padStart(2, '0')}`, scope = { officeId: 'office', childId: 'child', date };
        return [scopeKey(scope), { scope, revision: 1, fields: { body: `${date}の通信`, resultInfo: '元の療育結果', futurePlan: '' } }];
    });
    const repository = createLocalRepository({ seed }), gateway = createGateway(repository);
    let sequence = 0, reads = 0, saves = [], receive;
    const transport = {
        month: async address => { reads++; return Object.values((await repository.snapshot()).records).filter(item => item.scope.officeId === address.officeId && item.scope.childId === address.childId && item.scope.date.startsWith(address.month)); },
        read: scope => gateway.read(scope, principal),
        save: async command => { saves.push(command); return gateway.execute(command, principal); },
        watchMonth: (address, callback) => { receive = callback; return () => { receive = null; }; },
        ...options
    };
    const editor = createMonthEditor({ selection, transport, requestId: () => `month_request_${++sequence}` });
    return { editor, repository, gateway, transport, saves, reads: () => reads, notify: record => receive?.(record), external: (date, patch, revision = 1) => gateway.execute({ scope: { officeId: 'office', childId: 'child', date }, app: 'diary', patch, expectedRevision: revision, requestId: `external_request_${++sequence}` }, principal) };
}

test('monthly autosave submits only the edited day and field, preserving newer bodies on all twelve days', async () => {
    const f = fixture(); await f.editor.load();
    assert.equal(f.reads(), 1);
    assert.equal(f.editor.view().rows.length, 30);
    // Deliberately withhold notifications: the monthly UI still has old bodies.
    await f.external('2026-11-06', { body: '6日に保存された新しい通信' });
    f.editor.edit('2026-11-12', { resultInfo: '療育結果だけ編集' });
    assert.deepEqual(await f.editor.flush(), { saved: ['2026-11-12'], failed: [], disposed: false });
    assert.equal(f.saves.length, 1);
    assert.deepEqual(f.saves[0].patch, { resultInfo: '療育結果だけ編集' });
    const state = await f.repository.snapshot();
    assert.equal(state.records['office~child~2026-11-06'].fields.body, '6日に保存された新しい通信');
    assert.equal(state.records['office~child~2026-11-12'].fields.body, '2026-11-12の通信');
    assert.equal(Object.values(state.history).flat().length, 2);
    await f.editor.flush(); assert.equal(f.saves.length, 1); assert.equal(f.reads(), 1);
});

test('same-day stale revision stops the row, retains both candidates and does not erase a newer body', async () => {
    const f = fixture(); await f.editor.load();
    f.editor.edit('2026-11-06', { resultInfo: '自分の結果' });
    await f.external('2026-11-06', { body: '日誌側の新版' });
    const result = await f.editor.flush();
    assert.equal(result.failed[0].code, 'revision-conflict');
    let row = f.editor.view().rows.find(row => row.date === '2026-11-06');
    assert.equal(row.draft.resultInfo, '自分の結果'); assert.equal(row.conflict.fields.body, '日誌側の新版');
    f.editor.resolve('2026-11-06', true); await f.editor.flush();
    const state = await f.repository.snapshot();
    assert.equal(state.records['office~child~2026-11-06'].fields.body, '日誌側の新版');
    assert.equal(state.records['office~child~2026-11-06'].fields.resultInfo, '自分の結果');
    assert.deepEqual(state.history['office~child~2026-11-06'].at(-1).changed, ['resultInfo']);
});

test('month notifications update clean days, retain dirty days and ignore another child or month', async () => {
    const f = fixture(); await f.editor.load();
    f.editor.edit('2026-11-06', { externalInfo: '入力中' });
    f.notify(await f.external('2026-11-06', { body: '別の人の本文' }));
    f.notify(await f.external('2026-11-07', { body: '7日の新版' }));
    const rows = f.editor.view().rows;
    assert.equal(rows[5].draft.body, '入力中'); assert.equal(rows[5].conflict.fields.body, '別の人の本文');
    assert.equal(rows[6].draft.body, '7日の新版'); assert.equal(rows[6].dirty, false);
    f.notify({ scope: { officeId: 'office', childId: 'other', date: '2026-11-07' }, revision: 99, fields: { body: '違う児童' } });
    assert.equal(f.editor.view().rows[6].draft.body, '7日の新版');
    assert.throws(() => f.editor.edit('2026-12-01', { externalInfo: '別の日' }), { code: 'editor-not-ready' });
});

test('a date switch disposes the old month before a delayed read or remaining autosave can target the new month', async () => {
    let release;
    const f = fixture({ month: () => new Promise(resolve => { release = resolve; }) });
    const loading = f.editor.load(); f.editor.dispose(); release([]); await loading;
    assert.equal(f.editor.view().loaded, false); assert.equal(f.editor.view().rows.length, 0);
    await assert.rejects(f.editor.flush(), { code: 'editor-not-ready' }); assert.equal(f.saves.length, 0);
});

test('partial monthly success is reported per day and repeated flush uses the same receipt after a lost response', async () => {
    const f = fixture(); const send = f.transport.save;
    let first = true;
    f.transport.save = async command => { const value = await send(command); if (first) { first = false; throw new Error('response lost'); } return value; };
    await f.editor.load();
    f.editor.edit('2026-11-06', { resultInfo: '6日' }); f.editor.edit('2026-11-07', { resultInfo: '7日' });
    const initial = await f.editor.flush(); assert.deepEqual(initial.saved, ['2026-11-07']); assert.equal(initial.failed[0].date, '2026-11-06');
    await f.editor.flush();
    assert.equal(f.saves[0].requestId, f.saves[2].requestId);
    assert.equal(Object.values((await f.repository.snapshot()).history).flat().length, 2);
});

test('unsaved typing during a monthly save is retained for the next flush and duplicate flush calls share the operation', async () => {
    const f = fixture(); const send = f.transport.save; let release, started;
    let requestStarted = new Promise(resolve => { started = resolve; });
    f.transport.save = command => new Promise(resolve => { release = async () => resolve(await send(command)); started(); });
    await f.editor.load(); f.editor.edit('2026-11-06', { resultInfo: '保存開始時' });
    const first = f.editor.flush(); assert.equal(f.editor.flush(), first);
    await requestStarted;
    f.editor.edit('2026-11-06', { resultInfo: '保存待ち中の追加入力' }); await release(); await first;
    assert.equal(f.editor.view().rows[5].draft.resultInfo, '保存待ち中の追加入力'); assert.equal(f.editor.view().rows[5].dirty, true);
    requestStarted = new Promise(resolve => { started = resolve; });
    const second = f.editor.flush(); await requestStarted; await release(); await second;
    assert.equal(f.editor.view().rows[5].dirty, false);
});

test('wrong-scope reads cannot seed an editor, including records returned by the month endpoint', async () => {
    const scope = { officeId: 'office', childId: 'child', date: '2026-11-06' };
    const session = createEditorSession({ scope, app: 'diary', transport: { read: async () => ({ scope: { ...scope, date: '2026-11-13' }, revision: 1, fields: { body: '別日' } }) } });
    await assert.rejects(session.load(), { code: 'invalid-response' });
    assert.equal(session.view().loaded, false);
});
