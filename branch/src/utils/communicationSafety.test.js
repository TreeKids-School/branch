import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@babel/parser';
import { createCommunicationWriter, changedResultFields, metadataOnlyReport, sharedTablePatch, keepConflictAlternatives } from './communicationSafety.js';

function merge(previous, patch) {
    const next = structuredClone(previous || {});
    for (const [key, value] of Object.entries(patch)) next[key] = value && !Array.isArray(value) && typeof value === 'object' ? merge(next[key], value) : structuredClone(value);
    return next;
}
function fixture(reportD = 'base', sharedD = 'base') {
    const records = {
        report: { results: { child: { D: reportD, futurePlan: 'plan', B_result: 'keep' }, sibling: { D: 'sibling' } }, messages: { child: [{ text: 'keep chat' }] } },
        shared: { tree_comm_text: sharedD, future_plan: 'plan', transportTime: '14:00' }
    };
    const f = { records, writes: [], fail: false, retryWith: null };
    let sequence = 0;
    f.write = createCommunicationWriter({
        reportRef: () => 'report', sharedRef: () => 'shared', historyRef: (reportId, id) => `history/${reportId}/${id}`,
        id: () => `event-${++sequence}`, now: () => '2026-11-30T00:00:00Z',
        transact: async callback => {
            let staged = [];
            const transaction = {
                get: async ref => ({ exists: () => records[ref] !== undefined, data: () => structuredClone(records[ref]) }),
                set: (ref, data, options) => staged.push({ ref, data, options })
            };
            if (f.retryWith !== null) {
                await callback(transaction);
                records.report.results.child.D = f.retryWith;
                records.shared.tree_comm_text = f.retryWith;
                f.retryWith = null;
                staged = [];
            }
            const result = await callback(transaction);
            if (f.fail) throw new Error('transaction commit denied');
            for (const write of staged) records[write.ref] = write.options?.merge ? merge(records[write.ref], write.data) : structuredClone(write.data);
            f.writes.push(...staged);
            return result;
        }
    });
    f.payload = { reportId: 'office_2026-11-13', childId: 'child', date: '2026-11-13', officeId: 'office', authorId: 'staff', baseD: 'base', patch: { D: 'draft' } };
    return f;
}

test('a normal text save atomically archives both old copies and changes only explicit fields', async () => {
    const f = fixture();
    await f.write(f.payload);
    assert.equal(f.records.report.results.child.D, 'draft');
    assert.equal(f.records.shared.tree_comm_text, 'draft');
    assert.equal(f.records.report.results.child.B_result, 'keep');
    assert.equal(f.records.report.results.sibling.D, 'sibling');
    assert.equal(f.records.shared.future_plan, 'plan');
    assert.equal(f.records.report.messages.child[0].text, 'keep chat');
    const history = f.writes.find(write => write.ref.startsWith('history/')).data;
    assert.equal(history.previousReportD, 'base');
    assert.equal(history.previousSharedD, 'base');
    assert.equal(history.proposedD, 'draft');
});

test('a newer report or shared body is never silently overwritten; all alternatives are archived', async () => {
    for (const [report, shared] of [['remote', 'base'], ['base', 'external'], ['remote', 'external']]) {
        const f = fixture(report, shared);
        await assert.rejects(f.write(f.payload), error => error.code === 'communication-conflict' && error.details.reportD === report && error.details.sharedD === shared);
        assert.equal(f.records.report.results.child.D, report);
        assert.equal(f.records.shared.tree_comm_text, shared);
        assert.equal(f.writes.length, 1);
        assert.equal(f.writes[0].data.kind, 'conflict');
        assert.equal(f.writes[0].data.proposedD, 'draft');
    }
});

test('an explicit choice checks the current copies again and retains the unchosen draft', async () => {
    const f = fixture('report-new', 'shared-new');
    await assert.rejects(f.write(f.payload), { code: 'communication-conflict' });
    await f.write({ ...f.payload, baseD: 'report-new', baseSharedD: 'shared-new', patch: { D: 'shared-new' }, alternatives: ['draft', 'report-new', 'shared-new'] });
    assert.equal(f.records.report.results.child.D, 'shared-new');
    const history = f.writes.filter(write => write.ref.startsWith('history/'));
    assert.equal(history.length, 2);
    assert.deepEqual(history[1].data.alternatives, ['draft', 'report-new', 'shared-new']);
    f.records.shared.tree_comm_text = 'changed-again';
    await assert.rejects(f.write({ ...f.payload, baseD: 'shared-new', baseSharedD: 'shared-new' }), { code: 'communication-conflict' });
    assert.equal(f.records.shared.tree_comm_text, 'changed-again');
});

test('a transaction retry observes concurrent changes and archives the conflict instead of the stale save', async () => {
    const f = fixture();
    f.retryWith = 'concurrent';
    await assert.rejects(f.write(f.payload), { code: 'communication-conflict' });
    assert.equal(f.records.report.results.child.D, 'concurrent');
    assert.equal(f.writes.length, 1);
});

test('history-save failure prevents the body update and missing save baselines are rejected', async () => {
    const f = fixture();
    f.fail = true;
    await assert.rejects(f.write(f.payload), /commit denied/);
    assert.equal(f.records.report.results.child.D, 'base');
    assert.equal(f.records.shared.tree_comm_text, 'base');
    await assert.rejects(f.write({ ...f.payload, baseD: undefined }), /保存元/);
});

test('future-only updates never read a captured result.D into either body', async () => {
    const f = fixture('report-new', 'shared-new');
    await f.write({ ...f.payload, patch: { futurePlan: 'updated plan' }, baseD: undefined });
    assert.equal(f.records.report.results.child.D, 'report-new');
    assert.equal(f.records.shared.tree_comm_text, 'shared-new');
    assert.equal(f.records.shared.future_plan, 'updated plan');
    assert.equal(f.writes.some(write => write.ref.startsWith('history/')), false);
});

test('selecting an empty body is explicit, and non-body changes cannot resurrect old text', async () => {
    const f = fixture();
    await f.write({ ...f.payload, patch: { D: '' } });
    assert.equal(f.records.report.results.child.D, '');
    await f.write({ ...f.payload, patch: { isCompleted: true }, baseD: undefined });
    assert.equal(f.records.report.results.child.D, '');
});

test('both alternatives survive selection, closing and reopening, isolated by date and office', () => {
    const data = new Map();
    const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
    keepConflictAlternatives(storage, 'office-A/day-13', ['draft', 'remote', '']);
    keepConflictAlternatives(storage, 'office-A/day-13', ['remote']);
    assert.deepEqual(keepConflictAlternatives(storage, 'office-A/day-13', []).map(version => version.text), ['draft', 'remote', '']);
    assert.deepEqual(keepConflictAlternatives(storage, 'office-B/day-13', []), []);
});

test('failed or malformed local backups are not silently replaced', () => {
    let value = '{"unexpected":"original"}';
    const storage = { getItem: () => value, setItem: next => { value = next; } };
    assert.throws(() => keepConflictAlternatives(storage, 'scope', ['local', 'remote']), /中止/);
    assert.equal(value, '{"unexpected":"original"}');
    assert.throws(() => keepConflictAlternatives({ getItem: () => '[]', setItem: () => { throw new Error('full'); } }, 'scope', ['local', 'remote']), /full/);
});

const appSource = readFileSync(new URL('../App.jsx', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../components/MemoPanel.jsx', import.meta.url), 'utf8');
function allNodes(source) {
    const stack = [parse(source, { sourceType: 'module', plugins: ['jsx'] })];
    const nodes = [];
    while (stack.length) {
        const node = stack.pop();
        if (!node || typeof node !== 'object') continue;
        nodes.push(node);
        for (const [key, value] of Object.entries(node)) {
            if (['loc', 'extra'].includes(key)) continue;
            if (Array.isArray(value)) stack.push(...value); else if (value && typeof value === 'object') stack.push(value);
        }
    }
    return nodes;
}
const parsedApp = allNodes(appSource);
const parsedPanel = allNodes(panelSource);
function callback(source, globals, name, marker) {
    const nodes = source === appSource ? parsedApp : parsedPanel;
    const position = marker ? source.indexOf(marker) : 0;
    const node = name ? nodes.find(node => node.type === 'VariableDeclarator' && node.id.name === name).init :
        nodes.filter(node => /Function/.test(node.type) && node.start <= position && node.end > position).sort((a,b) => a.end-a.start-(b.end-b.start))[0];
    return runInNewContext(`(${source.slice(node.start, node.end)})`, globals);
}

test('actual global/program save never sends communication bodies or chat arrays', async () => {
    const writes = [];
    const save = callback(appSource, {
        requireCurrentReport() {}, selectedDate: '2026-11-13', isSandboxMode: false, setIsSyncing() {}, metadataOnlyReport,
        cs: async payload => { writes.push(payload); }, selectedOffice: { id: 'office' }, dailyTable: {}, globalLog: {}, changeLogs: [],
        getRemarksText: () => '', activeSavePromiseRef: { current: null }
    }, 'saveDailyData');
    await save('2026-11-13', [{ id: 'child' }], { child: [{ text: 'old chat' }] }, { child: { D: 'stale text', futurePlan: 'old plan' } }, '', {}, { programTitle: 'new title' });
    const report = writes.find(write => write.action === 'saveReport');
    assert.equal('results' in report.data, false);
    assert.equal('messages' in report.data, false);
    const shared = writes.find(write => write.action === 'saveIndividualTreeComm');
    assert.equal('tree_comm_text' in shared.data, false);
    assert.equal('future_plan' in shared.data, false);
});

test('actual transport and chat-only saves cannot write D or create fake body history', async () => {
    for (const change of [{ tableRow: { transportTime: '15:00' } }, { messagesList: [{ id: 'new', text: 'chat' }] }]) {
        const writes = [];
        const save = callback(appSource, {
            requireCurrentReport() {}, setIsSyncing() {}, children: [{ id: 'child', name: 'test' }],
            results: { child: { D: 'stale' } }, dailyTable: {}, dailyMessages: {}, getCurrentStaffName: () => 'staff',
            crypto: { randomUUID: () => 'log' }, setChangeLogs() {}, isSandboxMode: false,
            cs: async payload => { writes.push(payload); }, selectedDate: '2026-11-13', selectedOffice: { id: 'office' },
            sharedTablePatch, activeSavePromiseRef: { current: null }, reportBoundaryRef: { current: { isCurrent: () => true } }, reportToken: {}
        }, 'saveDailyDataGranular');
        await save({ childId: 'child', ...change });
        assert.equal(writes.some(write => write.action === 'saveChildResultPatch'), false);
        for (const write of writes.filter(write => write.action === 'saveIndividualTreeComm')) {
            assert.equal('tree_comm_text' in write.data, false);
            assert.equal('future_plan' in write.data, false);
        }
        assert.equal(writes.filter(write => write.action === 'saveChangeLogs').flatMap(write => write.logs).some(log => log.field === 'D'), false);
    }
});

test('actual external future_plan listener sends only the changed plan, despite captured stale result.D', async () => {
    const calls = [];
    const listener = callback(panelSource, {
        child: { id: 'child' }, result: { D: 'stale' }, initialFutureTextRef: { current: '' },
        setFuturePlanContent() {}, onSaveTree: async (childId, patch) => { calls.push(patch); }, setTreeSaveError() {}
    }, null, '[External App Sync] Detected future_plan');
    listener({ exists: () => true, data: () => ({ future_plan: 'new plan', tree_comm_text: 'new body' }) });
    assert.equal(calls[0].futurePlan, 'new plan');
    assert.equal('D' in calls[0], false);
});

test('actual editor synchronization preserves both copies even for the same staff name or an empty local draft', () => {
    for (const local of ['local draft', '']) {
        let conflict;
        const sync = callback(panelSource, {
            child: { id: 'child' }, result: { D: 'remote', staffName: 'same-staff' }, currentStaffName: 'same-staff',
            draftScope: 'scope', prevDraftScope: 'scope', setPrevDraftScope() {}, initialTextRef: { current: 'base' },
            treeContent: local, pendingBodyRef: { current: null }, hasConflict: false, conflictingDbText: '',
            initialFutureTextRef: { current: '' }, setFuturePlanContent() {}, receiveTreeConflict: value => { conflict = value; },
            setTreeContent: () => assert.fail('Neither body may be chosen automatically')
        }, null, 'Never choose either text automatically');
        sync();
        assert.equal(conflict, 'remote');
    }
});

test('the editor acknowledges its own pending save while retaining text typed during the request', () => {
    const base = { current: 'base' };
    const pending = { current: 'submitted text' };
    const sync = callback(panelSource, {
        child: { id: 'child' }, result: { D: 'submitted text' }, draftScope: 'scope', prevDraftScope: 'scope', setPrevDraftScope() {},
        initialTextRef: base, treeContent: 'new typing after submit', pendingBodyRef: pending, initialFutureTextRef: { current: '' },
        receiveTreeConflict: () => assert.fail('Own acknowledgment is not a conflict'), setTreeContent: () => assert.fail('New typing must survive')
    }, null, 'Never choose either text automatically');
    sync();
    assert.equal(base.current, 'submitted text');
    assert.equal(pending.current, null);
});

test('actual conflict selection keeps the conflict and draft visible if saving fails', async () => {
    const base = { current: 'base' };
    let failure;
    const save = callback(panelSource, {
        treeSaveInFlightRef: { current: false }, pendingBodyRef: { current: null }, latestTreeRef: { current: 'local' },
        initialTextRef: base, setTreeSaving() {}, setTreeSaveError: value => { failure = value; }, retainVersions: () => true,
        conflictingDbText: 'remote', conflictingSharedText: 'shared', child: { id: 'child' },
        onSaveTree: async () => { throw new Error('permission denied'); },
        setTreeContent: () => assert.fail('Draft cannot be replaced on failure'),
        setHasConflict: () => assert.fail('Conflict cannot be dismissed on failure')
    }, 'saveTreeDraft');
    assert.equal(await save({}, 'remote'), false);
    assert.equal(base.current, 'base');
    assert.equal(failure, 'permission denied');
});

test('actual conflict selection waits for confirmation before dismissing the chooser', async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    let dismissed = false;
    let chosen;
    const save = callback(panelSource, {
        treeSaveInFlightRef: { current: false }, pendingBodyRef: { current: null }, latestTreeRef: { current: 'local' },
        initialTextRef: { current: 'base' }, setTreeSaving() {}, setTreeSaveError() {}, retainVersions: () => true,
        conflictingDbText: 'remote', conflictingSharedText: 'shared', child: { id: 'child' },
        onSaveTree: async (id, patch, context) => {
            assert.equal(context.baseD, 'remote');
            assert.equal(context.baseSharedD, 'shared');
            assert.equal(context.alternatives.includes('local'), true);
            return pending;
        },
        setTreeContent: text => { chosen = text; }, setHasConflict: value => { dismissed = !value; },
        setConflictingDbText() {}, setConflictingSharedText() {}
    }, 'saveTreeDraft');
    const saving = save({}, 'shared');
    assert.equal(dismissed, false);
    assert.equal(chosen, undefined);
    finish({ D: 'shared' });
    assert.equal(await saving, true);
    assert.equal(dismissed, true);
    assert.equal(chosen, 'shared');
});
