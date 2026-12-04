import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@babel/parser';

// Exercise actual UI callbacks against synthetic data, without live Firebase access.
function callback(file, name, globals) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const ast = parse(source, { sourceType: 'module', plugins: ['jsx'] });
    function find(node) {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'VariableDeclarator' && node.id.name === name) return node.init;
        for (const value of Object.values(node)) {
            for (const child of Array.isArray(value) ? value : [value]) {
                const result = find(child);
                if (result) return result;
            }
        }
    }
    const node = find(ast);
    assert.ok(node, `Missing callback ${name}`);
    return runInNewContext(`(${source.slice(node.start, node.end)})`, globals);
}

function historyFixture(getDocs) {
    const state = { records: [], more: false, error: null };
    const globals = {
        PAGE_SIZE: 31, firestore: {}, officeId: 'office', child: { id: 'selected-child' }, untilDate: '2026-11-30',
        cursorRef: { current: null }, oldestDateRef: { current: null }, busyRef: { current: false }, mountedRef: { current: true },
        setLoading() {}, setEvidence() {}, setCandidateRecords() {}, setSearchDone() {}, searchCursorRef: { current: null }, setError: value => { state.error = value; },
        setRecords: update => { state.records = update(state.records); },
        setHasMore: value => { state.more = value; },
        collection: (...path) => ({ path: path.slice(1) }), documentId: () => '__name__',
        where: (...args) => ({ where: args }), orderBy: (...args) => ({ orderBy: args }),
        limit: count => ({ limit: count }),
        query: (ref, ...constraints) => ({ ...ref, constraints }),
        fetchPage: getDocs,
        getDocs: q => q.constraints.at(-1).limit === 1
            ? Promise.resolve({ docs: [record('2026-01-01')] }) : globals.fetchPage(q),
        lockErrorMessage: () => '履歴の読み込みに失敗しました。'
    };
    return { state, globals, load: callback('../components/TreeHistoryModal.jsx', 'loadPage', globals) };
}
const prefix = 'office~selected-child~';
const record = (date, text = '本文') => ({ id: prefix + date, data: () => ({ scope: { officeId: 'office', childId: 'selected-child', date }, fields: { body: text } }) });

test('history reads only one child through the selected date using the default index and a bounded query', async () => {
    let request;
    const f = historyFixture(async q => { request = q; return { docs: [] }; });
    await f.load(true);
    assert.equal(request.path.join('/'), 'communicationRecords');
    assert.equal(request.constraints[0].where.join('|'), '__name__|>=|' + prefix + '2026-11-01');
    assert.equal(request.constraints[1].where.join('|'), '__name__|<=|' + prefix + '2026-11-30');
    assert.equal(request.constraints[2].orderBy.join('|'), '__name__|asc');
    assert.equal(request.constraints.at(-1).limit, 31);
});

test('history displays the whole selected calendar month even when opened on the 26th', async () => {
    let request;
    const f = historyFixture(async q => { request = q; return { docs: [] }; });
    f.globals.untilDate = '2026-10-26';
    await f.load(true);
    assert.equal(request.constraints[0].where[2], prefix + '2026-10-01');
    assert.equal(request.constraints[1].where[2], prefix + '2026-10-31');
    assert.equal(f.globals.cursorRef.current, '2026-09-30');
});

test('monthly history respects leap years and does not overlap the preceding month', async () => {
    let request;
    const f = historyFixture(async q => { request = q; return { docs: [] }; });
    f.globals.untilDate = '2024-02-12';
    await f.load(true);
    assert.equal(request.constraints[0].where[2], prefix + '2024-02-01');
    assert.equal(request.constraints[1].where[2], prefix + '2024-02-29');
    assert.equal(f.globals.cursorRef.current, '2024-01-31');
});

test('pagination skips blank bodies and advances by calendar windows without overlapping dates', async () => {
    const docs = Array.from({ length: 20 }, (_, i) => record(`2026-11-${String(30 - i).padStart(2, '0')}`, i === 0 ? '  ' : '本文'));
    let request;
    const f = historyFixture(async q => { request = q; return { docs: [...docs].reverse() }; });
    await f.load(true);
    assert.equal(f.state.records.length, 19);
    assert.equal(f.state.more, true);
    assert.equal(f.globals.cursorRef.current, '2026-10-31');
    f.globals.oldestDateRef.current = '2026-10-01';
    f.globals.fetchPage = async q => { request = q; return { docs: [record('2026-10-31')] }; };
    await f.load();
    assert.equal(request.constraints[0].where[2], prefix + '2026-10-01');
    assert.equal(request.constraints[1].where[2], prefix + '2026-10-31');
    assert.equal(f.state.records.length, 20);
    assert.equal(f.state.records.at(-1).date, '2026-10-31');
    assert.equal(f.state.more, false);
});

test('failed history requests retain displayed records and can be retried', async () => {
    const f = historyFixture(async () => { throw new Error('quota'); });
    f.state.records = [{ date: '2026-11-01', text: '表示済み' }];
    await f.load();
    assert.equal(f.state.records[0].text, '表示済み');
    assert.ok(f.state.error);
    assert.equal(f.globals.busyRef.current, false);
    f.globals.fetchPage = async () => ({ docs: [record('2026-11-02')] });
    await f.load(true);
    assert.equal(f.state.error, null);
    assert.equal(f.state.records[0].date, '2026-11-02');
});

test('closing a history view ignores its delayed response and suppresses duplicate requests', async () => {
    let finish;
    let reads = 0;
    const f = historyFixture(() => { reads++; return new Promise(resolve => { finish = resolve; }); });
    f.globals.oldestDateRef.current = '2026-01-01';
    const pending = f.load();
    await f.load();
    assert.equal(reads, 1);
    f.globals.mountedRef.current = false;
    finish({ docs: [record('2026-11-01')] });
    await pending;
    assert.equal(f.state.records.length, 0);
});

test('long press opens the attendance/staff menu after 600ms; cancellation and secondary pointers do not', () => {
    let timer;
    let delay;
    let opened;
    const child = { id: 'child' };
    const globals = {
        children: [child], longPressTimers: { current: {} }, isPressing: { current: {} },
        hasTriggeredLongPress: { current: {} }, setPressingChildId() {},
        setStatusMenuChild: value => { opened = value; },
        setTimeout: (fn, ms) => { timer = fn; delay = ms; return 1; }, clearTimeout() {}
    };
    const start = callback('../App.jsx', 'startLongPress', globals);
    const event = { button: 0, isPrimary: true, persist() {} };
    start(event, 'child', 'regular');
    assert.equal(delay, 600);
    assert.equal(opened, undefined);
    timer();
    assert.equal(opened.child, child);
    assert.equal(globals.hasTriggeredLongPress.current.child, true);
    opened = undefined;
    start(event, 'child', 'regular');
    callback('../App.jsx', 'cancelLongPress', globals)(event, 'child');
    timer();
    assert.equal(opened, undefined);
    timer = undefined;
    start({ ...event, button: 2 }, 'child', 'regular');
    start({ ...event, isPrimary: false }, 'child', 'regular');
    assert.equal(timer, undefined);
});

test('comparison reads only displayed unchecked days in the selected office and isolates the selected child', async () => {
    const requests = [];
    let stored = {};
    const globals = {
        records: [{ date: '2026-11-25' }, { date: '2026-11-26' }, { date: '2026-11-27' }],
        evidence: { '2026-11-25': { status: 'ready' } }, officeId: 'office-A', child: { id: 'child-A' },
        checkingRef: { current: false }, busyRef: { current: false }, mountedRef: { current: true },
        setChecking() {}, setEvidence: update => { stored = update(stored); }, firestore: {},
        doc: (db, collection, id) => { requests.push([collection, id]); return id; },
        getDocFromServer: async id => {
            if (id.endsWith('27')) throw new Error('quota');
            return { exists: () => true, data: () => ({ messages: { 'child-A': [{ text: 'selected' }], 'child-B': [{ text: 'other' }] } }) };
        },
        lockErrorMessage: () => '読み込み失敗'
    };
    await callback('../components/TreeHistoryModal.jsx', 'checkStudy', globals)();
    assert.deepEqual(requests, [['reports', 'office-A_2026-11-26'], ['reports', 'office-A_2026-11-27']]);
    assert.equal(stored['2026-11-26'].messages[0].text, 'selected');
    assert.equal(stored['2026-11-27'].status, 'error');
    assert.equal(globals.checkingRef.current, false);
});
