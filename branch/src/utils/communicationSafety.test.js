import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@babel/parser';
import { createCommunicationWriter, changedResultFields, metadataOnlyReport, sharedTablePatch, keepConflictAlternatives } from './communicationSafety.js';
import { toCSV, parseCSV } from './csv.js';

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
    return runInNewContext(`(${source.slice(node.start, node.end)})`, {
        observedBodyRef: { current: globals.initialTextRef?.current || '' }, treeSavePromiseRef: { current: null }, conflictActiveRef: { current: false },
        observedFutureRef: { current: globals.initialFutureTextRef?.current || '' }, pendingFutureRef: { current: null },
        initialSharedRevisionRef: { current: 0 }, treeSaveInFlightRef: { current: false }, setFuturePlanNotice() {},
        latestFutureRef: { current: globals.futurePlanContent ?? globals.initialFutureTextRef?.current ?? '' },
        ...globals
    });
}

test('restoring a time sends only that field; restoring a body carries its editing revision', async () => {
    for (const type of ['tableRow', 'result']) {
        const writes = [], globals = {
            requireCurrentReport() {}, confirm: () => true, setIsSyncing() {}, selectedDate: '2026-12-01', selectedOffice: { id: 'office' },
            children: [{ id: 'child', name: '架空児童' }], getCurrentStaffName: () => '職員',
            results: { child: { D: '本文', __revision: 4 } }, dailyTable: { child: { transportTime: '15:00', endTime: '17:00' } },
            dailyMessages: {}, setDailyTable() {}, setDailyMessages() {}, setChangeLogs() {}, crypto: { randomUUID: () => 'restore-log' },
            sharedTablePatch, cs: async payload => { writes.push(payload); }, showToast() {}, console
        };
        await callback(appSource, globals, 'handleRestoreLog')({ type, childId: 'child', field: type === 'result' ? 'D' : 'transportTime', restoreValue: type === 'result' ? '過去の本文' : '14:00', description: '変更' });
        if (type === 'tableRow') assert.equal(JSON.stringify(writes[0].tablePatch), JSON.stringify({ transportTime: '14:00' }));
        else { assert.equal(writes[0].expectedRevision, 4); assert.equal(writes[0].patch.D, '過去の本文'); }
    }
});

test('a future-only save acknowledges its own text and revision without sending the body', async () => {
    const writes = [], futureBase = { current: '前の予定' }, revision = { current: 3 };
    const save = callback(panelSource, {
        treeSaveInFlightRef: { current: false }, setTreeSaving() {}, setTreeSaveError() {}, latestTreeRef: { current: '本文' },
        initialTextRef: { current: '本文' }, pendingBodyRef: { current: null }, initialFutureTextRef: futureBase, initialSharedRevisionRef: revision,
        child: { id: 'child' }, latestFutureRef: { current: '新しい予定' }, onSaveTree: async (_id, patch) => { writes.push(patch); return { futurePlan: '新しい予定', __revision: 4 }; }
    }, 'saveTreeDraft');
    assert.equal(await save({ futurePlan: '新しい予定' }), true);
    assert.equal('D' in writes[0], false); assert.equal(futureBase.current, '新しい予定'); assert.equal(revision.current, 4);
});

test('the actual assignment handler changes only staff metadata, with no template or draft change',async()=>{
    const writes=[];
    const assign=callback(appSource,{requireCurrentReport(){},dailyTable:{child:{assignedStaff:'A'}},setDailyTable(){},
        saveDailyDataGranular:async payload=>writes.push(payload),reportBoundaryRef:{current:{isCurrent:()=>true}},reportToken:{},
        selectedDate:'2026-12-07',selectedOffice:{id:'office'},results:{child:{D:'本文',__revision:4}},
        greetingTemplates:{A:'Aの挨拶',B:'Bの挨拶'},
        localStorage:{getItem:()=>assert.fail('must not access a body draft'),setItem:()=>assert.fail('must not edit a body draft')},showToast(){},
        handleOpenChildPanel:()=>assert.fail('must not open or edit the communication')
    },'handleAssignStaff');
    await assign('child','B');
    assert.equal(writes.length,1);assert.equal(writes[0].result,undefined);assert.equal(writes[0].tablePatch.assignedStaff,'B');
});

test('a staff assignment finishing after a date switch cannot insert into the new screen',async()=>{
    const assign=callback(appSource,{requireCurrentReport(){},dailyTable:{},setDailyTable(){},saveDailyDataGranular:async()=>{},
        reportBoundaryRef:{current:{isCurrent:()=>false}},reportToken:{},
        localStorage:{setItem:()=>assert.fail('must not write a new-screen draft')},handleOpenChildPanel:()=>assert.fail('must not open a new-screen editor')
    },'handleAssignStaff');
    await assign('child','B');
});

test('the actual daily backup exports canonical body and future plan without a save request', async () => {
    let output;
    const report={children:[{id:'child',name:'架空児童'}],results:{child:{D:'正本から取得した通信',futurePlan:'正本から取得した予定',__revision:4}},messages:{child:[{tag:'【今後の予定】',text:'古いメモの予定'}]},dailyTable:{child:{transportTime:'15:00'}}};
    const exportCSV=callback(appSource,{
        selectedOffice:{id:'office'},selectedDate:'2026-12-01',children:report.children,results:report.results,dailyMessages:report.messages,
        dailyTable:report.dailyTable,summaryC:'',globalLog:{},showToast(){},toCSV,Blob,
        URL:{createObjectURL:blob=>{output=blob;return 'blob:fictional';},revokeObjectURL(){}},
        document:{createElement:()=>({click(){}}),body:{appendChild(){},removeChild(){}}},
        setTimeout(){},cs:()=>assert.fail('daily export must not write or read another storage target')
    },'exportBackupCSV');
    await exportCSV('day');
    const csv=await output.text();
    assert.match(csv,/正本から取得した通信/); assert.match(csv,/正本から取得した予定/);
    const rows=parseCSV(csv),headers=rows[0];
    assert.equal(rows[1][headers.indexOf('今後の予定')],'正本から取得した予定');
    assert.equal(JSON.parse(rows[1][headers.indexOf('復元用データ')]).r.__revision,4);
    assert.equal(rows.length,2);
});

test('the actual print path renders the diary without a database dependency', () => {
    let html='',printed=0;
    const source=readFileSync(new URL('./print.js',import.meta.url),'utf8').replace(/^import .*;\r?$/gm,'').replace(/^export /gm,'');
    const print=runInNewContext(source+'\nprintAllDocuments;',{
        window:{open:()=>({document:{write:value=>{html=value;},close(){}},print:()=>{printed++;}})},
        setTimeout:callback=>callback(),parseForceSheet:()=>({}),getRoleFromPost:()=>''
    });
    print([{id:'child',name:'架空児童'}],{child:{D:'正本本文'}},'','2026-12-01',{child:{transportTime:'15:00'}},{child:[{tag:'【学習】',text:'印刷確認の学習メモ'}]},{});
    assert.match(html,/架空児童/); assert.match(html,/【学習】/); assert.match(html,/15:00/); assert.equal(printed,1);
});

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
    assert.equal(writes.some(write => write.action === 'saveIndividualTreeComm'), false);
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
        assert.equal(writes.some(write => write.action === 'saveIndividualTreeComm'), false);
        for (const write of writes.filter(write => write.action === 'saveIndividualTreeComm')) {
            assert.equal('tree_comm_text' in write.data, false);
            assert.equal('future_plan' in write.data, false);
        }
        assert.equal(writes.filter(write => write.action === 'saveChangeLogs').flatMap(write => write.logs).some(log => log.field === 'D'), false);
    }
});

test('saved future-plan notifications update the idle editor without resaving a legacy mirror or captured body', () => {
    const calls = [];
    let future;
    const sync = callback(panelSource, {
        child: { id: 'child' }, result: { D: 'base', futurePlan: 'new plan' }, draftScope: 'scope', prevDraftScope: 'scope', setPrevDraftScope() {},
        initialTextRef: { current: 'base' }, observedBodyRef: { current: 'base' }, treeContent: 'base', pendingBodyRef: { current: null },
        initialFutureTextRef: { current: '' }, futurePlanContent: '', setFuturePlanContent: value => { future = value; },
        onSaveTree: (...args) => calls.push(args)
    }, null, 'Never choose either text automatically');
    sync(); assert.equal(future, 'new plan'); assert.equal(calls.length, 0);
});

test('a remote future-plan notification preserves local typing and its baseline for revision checking', () => {
    const baseline = { current: 'original plan' };
    const sync = callback(panelSource, {
        child: { id: 'child' }, result: { D: 'base', futurePlan: 'remote plan' }, draftScope: 'scope', prevDraftScope: 'scope', setPrevDraftScope() {},
        initialTextRef: { current: 'base' }, observedBodyRef: { current: 'base' }, treeContent: 'base', pendingBodyRef: { current: null },
        initialFutureTextRef: baseline, futurePlanContent: 'unsaved typing',
        setFuturePlanContent: () => assert.fail('Incoming notifications must not erase a draft')
    }, null, 'Never choose either text automatically');
    sync(); assert.equal(baseline.current, 'original plan');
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

test('typing after a successful save does not turn an unchanged old prop into a conflict', () => {
    let conflicts = 0;
    const sync = callback(panelSource, {
        child: { id: 'child' }, result: { D: 'old prop' }, draftScope: 'scope', prevDraftScope: 'scope', setPrevDraftScope() {},
        initialTextRef: { current: 'successfully saved' }, observedBodyRef: { current: 'old prop' }, treeContent: 'successfully saved plus typing',
        pendingBodyRef: { current: 'successfully saved' }, initialFutureTextRef: { current: '' },
        receiveTreeConflict: () => { conflicts++; }, setTreeContent: () => assert.fail('Typing must not be replaced')
    }, null, 'Never choose either text automatically');
    for (let key = 0; key < 5; key++) sync();
    assert.equal(conflicts, 0);
});

test('a real new saved body notifies once, and continued typing does not repeat the same conflict', () => {
    const result = { D: 'remote changed' };
    const conflicts = [];
    const sync = callback(panelSource, {
        child: { id: 'child' }, result, draftScope: 'scope', prevDraftScope: 'scope', setPrevDraftScope() {},
        initialTextRef: { current: 'base' }, observedBodyRef: { current: 'base' }, treeContent: 'local typing', hasConflict: false,
        pendingBodyRef: { current: null }, initialFutureTextRef: { current: '' },
        receiveTreeConflict: text => conflicts.push(text), setTreeContent: () => assert.fail('Typing must not be replaced')
    }, null, 'Never choose either text automatically');
    for (let key = 0; key < 5; key++) sync();
    assert.deepEqual(conflicts, ['remote changed']);
    result.D = 'another remote change';
    sync();
    assert.deepEqual(conflicts, ['remote changed', 'another remote change']);
});

test('an idle editor follows the updated saved body without declaring a draft conflict', () => {
    const base = { current: 'base' };
    let visible;
    const sync = callback(panelSource, { child: { id: 'child' }, result: { D: 'new remote body' }, draftScope: 'scope', prevDraftScope: 'scope', setPrevDraftScope() {},
        initialTextRef: base, observedBodyRef: { current: 'base' }, treeContent: 'base', treeSaveInFlightRef: { current: false }, pendingBodyRef: { current: null }, initialFutureTextRef: { current: '' },
        setTreeContent: text => { visible = text; }, receiveTreeConflict: () => assert.fail('There is no local body edit to conflict with') }, null, 'Never choose either text automatically');
    sync();
    assert.equal(visible, 'new remote body');
    assert.equal(base.current, 'new remote body');
});

function closeFixture(overrides = {}) {
    const f = { closed: 0, saves: [], warnings: 0, drafts: 0 };
    f.globals = { closePendingRef: { current: false }, setCloseRequested() {}, treeSavePromiseRef: { current: null },
        child: { id: 'child' }, conflictActiveRef: { current: false }, hydratedDraftScope: 'scope', draftScope: 'scope',
        futurePlanContent: 'plan', initialFutureTextRef: { current: 'plan' }, latestTreeRef: { current: 'body' }, initialTextRef: { current: 'body' },
        latestFutureRef: { current: 'plan' }, persistLocalDraft: () => { f.drafts++; return true; },
        window: { confirm: () => { f.warnings++; return true; } },
        saveTreeDraft: async patch => { f.saves.push(patch); return true; }, onClose: () => { f.closed++; }, ...overrides };
    f.globals.hasUnsavedChangesNow=()=>f.globals.latestTreeRef.current!==f.globals.initialTextRef.current||f.globals.latestFutureRef.current!==f.globals.initialFutureTextRef.current;
    f.close = callback(panelSource, f.globals, 'handleClose');
    return f;
}

test('closing an unchanged memo/tree panel needs no cloud request', async () => {
    const f = closeFixture();
    await f.close();
    assert.equal(f.closed, 1);
    assert.equal(f.saves.length, 0);
    assert.equal(f.warnings, 0);
});

test('close waits for a requested save and warns about additional typing without sending it', async () => {
    let finish;
    const f = closeFixture({ treeSavePromiseRef: { current: new Promise(resolve => { finish = resolve; }) }, latestTreeRef: { current: 'new typing' } });
    const closing = f.close();
    await f.close();
    assert.equal(f.closed, 0);
    assert.equal(f.saves.length, 0);
    finish();
    await closing;
    assert.equal(f.closed, 1);
    assert.equal(f.saves.length, 0);
    assert.equal(f.warnings, 1);
    assert.equal(f.drafts, 1);
});

test('cancelling the unsaved-close warning keeps the panel open; accepting closes with its draft retained', async () => {
    let choice=false;
    const f = closeFixture({ latestTreeRef: { current: 'unsaved' }, window:{confirm:()=>choice} });
    await f.close();
    assert.equal(f.closed, 0);
    assert.equal(f.globals.closePendingRef.current, false);
    choice=true;await f.close();
    assert.equal(f.closed, 1);
    assert.equal(f.saves.length,0);assert.equal(f.drafts,2);
});

test('a future-plan-only draft warns on close and a draft storage failure prevents closing',async()=>{
    const f=closeFixture({latestFutureRef:{current:'unsaved future'}});
    await f.close();assert.equal(f.warnings,1);assert.equal(f.saves.length,0);
    const failed=closeFixture({persistLocalDraft:()=>false});await failed.close();assert.equal(failed.closed,0);
});

test('no effect can autosave communication text or plans; only explicit handlers invoke saving',()=>{
    const effects=parsedPanel.filter(node=>node.type==='CallExpression'&&node.callee.name==='useEffect');
    for(const effect of effects){const code=panelSource.slice(effect.arguments[0].start,effect.arguments[0].end);assert.doesNotMatch(code,/\b(?:saveTreeDraft|onSaveTree|saveTreeForReport)\s*\(/);}
});

test('manual save sends the changed plan and close occurs only after successful confirmation',async()=>{
    const writes=[],closed=[];
    let success=false;
    const save=callback(panelSource,{hasConflict:false,treeSaveInFlightRef:{current:false},hydratedDraftScope:'scope',draftScope:'scope',
        latestFutureRef:{current:'edited'},initialFutureTextRef:{current:'base'},
        saveTreeDraft:async patch=>{writes.push(patch);return success;},setFuturePlanNotice(){},hasUnsavedChangesNow:()=>false,onClose:()=>closed.push(true)
    },'handleManualSave');
    await save(true);assert.equal(closed.length,0);
    success=true;await save(true);assert.equal(closed.length,1);assert.equal(writes[0].futurePlan,'edited');
});

test('a plan acknowledgement preserves typing back to the old base during a pending save',()=>{
    const pending={current:'submitted plan'},base={current:'base plan'};
    const sync=callback(panelSource,{child:{id:'child'},result:{D:'body',futurePlan:'submitted plan'},draftScope:'scope',prevDraftScope:'scope',setPrevDraftScope(){},
        observedBodyRef:{current:'body'},initialTextRef:{current:'body'},treeContent:'body',
        initialFutureTextRef:base,observedFutureRef:{current:'base plan'},pendingFutureRef:pending,futurePlanContent:'base plan',treeSaveInFlightRef:{current:true},
        setFuturePlanContent:()=>assert.fail('own acknowledgement must not replace current input')
    },null,'Never choose either text automatically');
    sync();assert.equal(base.current,'submitted plan');assert.equal(pending.current,null);
});

test('an unchanged old plan prop or older revision cannot restore text after a confirmed save',()=>{
    for(const revision of [2,3]){
        const sync=callback(panelSource,{child:{id:'child'},result:{D:'body',futurePlan:'old plan',__revision:revision},draftScope:'scope',prevDraftScope:'scope',setPrevDraftScope(){},
            observedBodyRef:{current:'body'},initialTextRef:{current:'body'},treeContent:'body',
            initialFutureTextRef:{current:'saved plan'},initialSharedRevisionRef:{current:3},observedFutureRef:{current:'old plan'},futurePlanContent:'saved plan',
            setFuturePlanContent:()=>assert.fail('old props must not roll back an acknowledged save')
        },null,'Never choose either text automatically');sync();
    }
});

test('an intentional empty body is retained locally before closing',()=>{
    let stored;
    const persist=callback(panelSource,{child:{id:'child'},hydratedDraftScope:'scope',draftScope:'scope',latestTreeRef:{current:''},latestFutureRef:{current:''},
        initialTextRef:{current:'saved body'},initialFutureTextRef:{current:''},initialSharedRevisionRef:{current:3},
        chatDraftRef:{current:{text:'',tags:[]}},hasUnsavedChangesNow:()=>true,getDraftKey:()=> 'draft-key',
        localStorage:{setItem:(_key,value)=>{stored=JSON.parse(value);}},setTreeSaveError:()=>assert.fail('must retain draft')
    },'persistLocalDraft');
    assert.equal(persist(),true);assert.equal(stored.D,'');assert.equal(stored.baseD,'saved body');assert.equal(stored.expectedRevision,3);
});

test('manual saving preserves future-plan typing added while the save was pending',async()=>{
    let finish;const future={current:'submitted'},baseline={current:'base'};
    const save=callback(panelSource,{treeSaveInFlightRef:{current:false},setTreeSaving(){},setTreeSaveError(){},child:{id:'child'},
        latestTreeRef:{current:'body'},initialTextRef:{current:'body'},latestFutureRef:future,initialFutureTextRef:baseline,
        onSaveTree:()=>new Promise(resolve=>{finish=resolve;})
    },'saveTreeDraft');
    const pending=save({futurePlan:'submitted'});future.current='submitted plus typing';finish({futurePlan:'submitted',__revision:3});
    assert.equal(await pending,false,'save-and-close must stay open when more typing exists');
    assert.equal(future.current,'submitted plus typing');assert.equal(baseline.current,'submitted');
});

test('an unrelated newer notification cannot rebase an acknowledged local plan that differs from it',()=>{
    const revision={current:3};
    const sync=callback(panelSource,{hasConflict:false,treeSaving:false,latestTreeRef:{current:'body'},initialTextRef:{current:'body'},
        futurePlanContent:'my plan',initialFutureTextRef:{current:'my plan'},result:{D:'body',futurePlan:'remote plan',__revision:4},initialSharedRevisionRef:revision
    },null,'if(!hasConflict&&!treeSaving');
    sync();assert.equal(revision.current,3);
});
