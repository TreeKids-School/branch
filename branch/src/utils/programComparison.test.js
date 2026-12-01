import test from 'node:test';
import assert from 'node:assert/strict';
import { comparePrograms, dailyPrograms, programMessages, programNeedsCheck } from './programComparison.js';
import { analyzeAuditMonth, compactAuditReport, needsExtraCheck, createMonthlyAuditStore } from './monthlyAudit.js';

const craft = '折り紙の角をそろえながら、紙飛行機を作って飛ばしました。';
const sport = 'ボールを使った運動で、順番を守りながらキャッチボールをしました。';
const data = (text, messages = []) => compactAuditReport('2026-11-02', {
    globalLog: { programs: [{ title: '工作', summary: craft }, { title: '運動', summary: sport }] },
    results: { child: { D: text } }, messages: { child: messages }
});

test('program evidence is captured from current/legacy programs and program tags only', () => {
    assert.deepEqual(dailyPrograms({ programTitle: '工作', programSummary: craft }), [{ title: '工作', text: craft }]);
    const messages = [{ tag: '【プログラム】', text: craft }, { tag: ['学習', 'プログラム'], text: sport }, { text: `【プログラム】${craft}` }, { tag: '学習', text: sport }];
    assert.equal(programMessages(messages).length, 3);
    const report = data(craft, messages);
    assert.equal(report.programMessages.child.length, 3);
    assert.equal(report.programs.length, 2);
});

test('unassigned daily programs accept any full summary, but a title or fragment alone cannot confirm use', () => {
    assert.equal(comparePrograms(data(craft), 'child', craft).status, 'matched');
    assert.equal(comparePrograms(data(sport), 'child', sport).status, 'matched');
    assert.equal(comparePrograms(data('工作をしました。'), 'child', '工作をしました。').status, 'unmatched');
    assert.equal(comparePrograms(data(''), 'child', '').status, 'missing-body');
});

test('personal program memos take precedence and preserve partial use of several memos', () => {
    const report = data(sport, [{ tag: 'プログラム', text: craft }]);
    assert.equal(comparePrograms(report, 'child', sport).status, 'unmatched');
    assert.equal(comparePrograms(report, 'child', craft).status, 'matched');
    report.programMessages.child.push({ text: sport });
    assert.equal(comparePrograms(report, 'child', craft).status, 'partial');
});

test('missing, old-cache and short evidence are not flagged as program mismatches', () => {
    assert.equal(comparePrograms({ programs: [], programMessages: {} }, 'child', craft).status, 'no-programs');
    assert.equal(comparePrograms({ programs: [{ title: '工作', text: '' }], programMessages: {} }, 'child', craft).status, 'short');
    assert.equal(comparePrograms({}, 'child', craft).status, 'unchecked');
    assert.equal(programNeedsCheck({ program: { status: 'short' } }), false);
});

test('program comparison is read-only, finds this child on other dates and enables cached extra checks', async () => {
    const reports = { a: data(sport, [{ tag: 'プログラム', text: craft }]), b: { ...data(craft), date: '2026-11-03' } };
    const before = JSON.stringify(reports);
    const rows = analyzeAuditMonth({ reports });
    const mismatch = rows.find(row => row.date === '2026-11-02');
    assert.equal(mismatch.status, 'unmatched');
    assert.equal(programNeedsCheck(mismatch), true);
    assert.equal(needsExtraCheck(mismatch), true);
    assert.deepEqual(mismatch.program.items[0].otherDates, ['2026-11-03']);
    assert.equal(JSON.stringify(reports), before);
    let reads = 0;
    const cached = new Map();
    const store = createMonthlyAuditStore({ cache: { get: async key => cached.get(key), set: async (key, value) => cached.set(key, value) }, readReport: async () => null, readShared: async () => { reads++; return { text: craft }; } });
    const scope = { projectId: 'demo', userId: 'staff', officeId: 'office', month: '2026-11' };
    await store.loadMismatchShared(scope, mismatch);
    await store.loadMismatchShared(scope, mismatch);
    assert.equal(reads, 2);
});
