import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@babel/parser';
import {
    localDateString, reportScopeKey, createReportBoundary, assertReportWritable,
    appendConfirmedMessage, draftStorageKey, treeDraftConflicts
} from './reportScope.js';

// Execute the actual callbacks with synthetic records, never a live Firebase client.
const appSource = readFileSync(new URL('../App.jsx', import.meta.url), 'utf8');
const ast = parse(appSource, { sourceType: 'module', plugins: ['jsx'] });
function findVariable(node, name) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.id.name === name) return node.init;
    for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
            for (const entry of value) { const found = findVariable(entry, name); if (found) return found; }
        } else if (value && typeof value === 'object') {
            const found = findVariable(value, name); if (found) return found;
        }
    }
}
function actualFunction(name, globals, argumentIndex) {
    let node = findVariable(ast, name);
    if (argumentIndex !== undefined) node = node.arguments[argumentIndex];
    return runInNewContext(`(${appSource.slice(node.start, node.end)})`, globals);
}
const key = date => reportScopeKey(date, 'office', 'user');

test('switching dates keeps the existing destination newsletter, even with the same last-opened child', () => {
    const boundary = createReportBoundary();
    boundary.select(key('2026-11-13'));
    const token = boundary.select(key('2026-11-14'));
    let results = { child: { D: '13日に入力した本文' } };
    const incoming = { child: { D: '14日にすでに保存してある本文' } };
    const callback = actualFunction('unsubscribeReport', {
        isCurrentReport: () => boundary.isCurrent(token), reportToken: token,
        selectedChildId: 'child', lastPanelData: { memo: 'child' }, isSandboxMode: false,
        setResults: value => { results = typeof value === 'function' ? value(results) : value; },
        setActiveLocks() {}, setSummaryC() {}, setDailyMessages() {}, setChildren() {},
        setDailyTable() {}, setGlobalLog() {}, setLoadedReportToken() {}, setIsSyncing() {}
    }, 1);
    callback({ exists: () => true, data: () => ({ results: incoming }), metadata: { hasPendingWrites: false } });
    assert.equal(results.child.D, '14日にすでに保存してある本文');
    assert.equal(results, incoming);
});

test('late snapshots from an old day do not replace the current day', () => {
    const boundary = createReportBoundary();
    const old = boundary.select(key('2026-11-13'));
    boundary.select(key('2026-11-14'));
    const callback = actualFunction('unsubscribeReport', {
        isCurrentReport: () => boundary.isCurrent(old),
        setResults: () => assert.fail('Old report was applied to current day')
    }, 1);
    callback({ exists: () => true, data: () => ({ results: { child: { D: '旧日付' } } }) });
});

test('a chat send finishing after a date switch remains in its source report', async () => {
    const boundary = createReportBoundary();
    const token = boundary.select(key('2026-11-13'));
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const destination = { child: [{ id: 'b', text: '14日の既存メモ' }] };
    let visibleMessages = destination;
    const writes = [];
    const send = actualFunction('sendMessage', {
        requireCurrentReport: () => assertReportWritable(boundary, token, token),
        selectedDate: '2026-11-13', selectedOffice: { id: 'office' },
        reportToken: token, reportBoundaryRef: { current: boundary }, appendConfirmedMessage,
        getCurrentStaffName: () => 'テスト', crypto: { randomUUID: () => 'new' },
        dailyMessages: { child: [{ id: 'a', text: '13日の既存メモ' }] },
        saveDailyDataGranular: async payload => { writes.push({ date: '2026-11-13', ...payload }); await pending; },
        setDailyMessages: updater => { visibleMessages = updater(visibleMessages); }
    });
    const sending = send('child', '13日の新しいメモ', null, { date: '2026-11-13', officeId: 'office' });
    boundary.select(key('2026-11-14'));
    finish(); await sending;
    assert.equal(writes.length, 1);
    assert.equal(writes[0].date, '2026-11-13');
    assert.equal(visibleMessages, destination);
    assert.equal(visibleMessages.child.length, 1);
});

test('stale tree autosave and a save before the destination loads cannot reach storage', async () => {
    const boundary = createReportBoundary();
    const tokenA = boundary.select(key('2026-11-13'));
    const tokenB = boundary.select(key('2026-11-14'));
    for (const loadedToken of [tokenA, null]) {
        const save = actualFunction('saveDailyDataGranular', {
            requireCurrentReport: () => assertReportWritable(boundary, tokenB, loadedToken),
            cs: () => assert.fail('Unloaded report reached storage')
        });
        await assert.rejects(save({ childId: 'child', result: { D: '13日の本文' } }), { code: 'report-context-changed' });
    }
    const staleSave = actualFunction('saveResults', {
        requireCurrentReport: () => assertReportWritable(boundary, tokenA, tokenA),
        setResults: () => assert.fail('Stale editor changed visible results')
    });
    await assert.rejects(staleSave({ child: { D: '旧日付' } }, '', 'child'), { code: 'report-context-changed' });
});

test('returning to the same day does not revive callbacks from the earlier visit', () => {
    const boundary = createReportBoundary();
    const first = boundary.select(key('2026-11-13'));
    boundary.select(key('2026-11-14'));
    const second = boundary.select(key('2026-11-13'));
    assert.notEqual(first, second);
    assert.equal(boundary.isCurrent(first), false);
    assert.throws(() => assertReportWritable(boundary, first, first), { code: 'report-context-changed' });
    assert.doesNotThrow(() => assertReportWritable(boundary, second, second));
});

test('an editor cannot send a draft to a different date or office through a newer handler', async () => {
    const send = actualFunction('sendMessage', {
        requireCurrentReport() {}, selectedDate: '2026-11-14', selectedOffice: { id: 'office' },
        getCurrentStaffName: () => assert.fail('Mismatched draft reached send processing')
    });
    for (const sourceContext of [{ date: '2026-11-13', officeId: 'office' }, { date: '2026-11-14', officeId: 'other' }]) {
        await assert.rejects(send('child', '別日の下書き', null, sourceContext), /保存先が一致しません/);
    }
});

test('draft keys isolate dates, offices and children', () => {
    const keys = [
        draftStorageKey('2026-11-13', 'office', 'child'),
        draftStorageKey('2026-11-14', 'office', 'child'),
        draftStorageKey('2026-11-13', 'other-office', 'child'),
        draftStorageKey('2026-11-13', 'office', 'other-child')
    ];
    assert.equal(new Set(keys).size, 4);
});

test('an old draft cannot silently overwrite an existing destination newsletter', () => {
    assert.equal(treeDraftConflicts({ D: '13日の古い本文' }, '14日の既存本文'), true);
    assert.equal(treeDraftConflicts({ D: '古い下書き', baseD: '旧バージョン' }, '新しい既存本文'), true);
    assert.equal(treeDraftConflicts({ D: '編集中', baseD: '元の本文' }, '元の本文'), false);
    assert.equal(treeDraftConflicts({ D: '同じ本文' }, '同じ本文'), false);
    assert.equal(treeDraftConflicts({ D: '', baseD: '元の本文' }, '元の本文'), false);
    assert.equal(treeDraftConflicts({ D: '', baseD: '元の本文' }, '別画面の新しい本文'), true);
});

test('today uses device-local calendar dates, including before 09:00', () => {
    assert.equal(localDateString(new Date(2026, 10, 13, 0, 1)), '2026-11-13');
    assert.equal(localDateString(new Date(2026, 10, 13, 8, 30)), '2026-11-13');
    assert.equal(localDateString(new Date(2026, 0, 1, 0, 1)), '2026-01-01');
});
