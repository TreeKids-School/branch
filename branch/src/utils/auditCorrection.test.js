import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuditCorrectionWriter, auditEvidenceKey } from './auditCorrection.js';

const memo = '計算プリントに集中して取り組み、最後まで自分の力で解きました。';
const program = '紙飛行機を折り、友だちと一緒に飛ばして楽しみました。';
function fixture() {
    const original = '以前に保存されていた別の日の活動についてのお便りです。';
    const chosen = memo + '\n' + program;
    const f = { failHistory: false, writes: [] };
    f.docs = new Map([
        ['reports/office_2026-11-09', { results: { child: { D: original, futurePlan: '次回の予定' }, other: { D: '別の児童' } }, messages: { child: [{ text: memo }] }, globalLog: { programs: [{ title: '工作', summary: program }] }, dailyTable: { child: { endTime: '17:00' } } }],
        ['shared/child/2026-11-09', { tree_comm_text: original, future_plan: '外部の予定' }],
        ['shared/child/office_2026-11-09', { tree_comm_text: chosen }],
        ['reports/office_2026-11-13', { results: { child: { D: '別の日' } } }]
    ]);
    f.request = { userId: 'staff', authorId: 'staff', officeId: 'office', childId: 'child', date: '2026-11-09', variant: 'office', baseD: original,
        baseCopies: { legacy: { exists: true, text: original }, office: { exists: true, text: chosen } },
        evidenceKey: auditEvidenceKey({ allMessages: { child: [{ text: memo }] }, programs: [{ title: '工作', text: program }] }, 'child') };
    const merge = (a, b) => { const out = structuredClone(a || {}); for (const [key, value] of Object.entries(b)) out[key] = value && typeof value === 'object' && !Array.isArray(value) ? merge(out[key], value) : value; return out; };
    f.write = createAuditCorrectionWriter({ id: () => 'event', now: () => '2026-11-30T10:00:00Z', reportRef: id => `reports/${id}`, sharedRef: (child, date) => `shared/${child}/${date}`, historyRef: (report, event) => `history/${report}/${event}`,
        transact: async work => {
            const staged = [];
            const outcome = await work({ get: async ref => ({ exists: () => f.docs.has(ref), data: () => structuredClone(f.docs.get(ref)) }), set: (ref, data, options) => {
                if (f.failHistory && ref.startsWith('history/')) throw new Error('history denied');
                staged.push({ ref, data, options });
            } });
            for (const write of staged) f.docs.set(write.ref, write.options?.merge ? merge(f.docs.get(write.ref), write.data) : structuredClone(write.data));
            f.writes.push(...staged);
            return outcome;
        } });
    return f;
}

test('one explicit correction archives all three originals and updates only the selected child/date bodies atomically', async () => {
    const f = fixture();
    const result = await f.write(f.request);
    assert.equal(result.status, 'OK');
    const report = f.docs.get('reports/office_2026-11-09');
    assert.equal(report.results.child.D, memo + '\n' + program);
    assert.equal(report.results.child.futurePlan, '次回の予定');
    assert.equal(report.results.other.D, '別の児童');
    assert.equal(report.dailyTable.child.endTime, '17:00');
    assert.equal(f.docs.get('reports/office_2026-11-13').results.child.D, '別の日');
    assert.equal(f.docs.get('shared/child/2026-11-09').future_plan, '外部の予定');
    assert.equal(f.docs.get('shared/child/2026-11-09').tree_comm_text, result.text);
    const archive = f.docs.get('history/office_2026-11-09/event');
    assert.equal(archive.previousReportD, f.request.baseD);
    assert.equal(archive.previousSharedD, f.request.baseCopies.legacy.text);
    assert.equal(archive.previousOfficeSharedD, f.request.baseCopies.office.text);
    assert.deepEqual(archive.evidenceCounts, { legacy: 0, office: 2, total: 2 });
    assert.equal(f.writes.length, 4);
});

test('a changed report, either shared copy or evidence stops the correction with no writes', async () => {
    for (const change of ['report', 'legacy', 'office', 'evidence']) {
        const f = fixture();
        if (change === 'report') f.docs.get('reports/office_2026-11-09').results.child.D = '新しい本文';
        if (change === 'legacy') f.docs.get('shared/child/2026-11-09').tree_comm_text = '変更後';
        if (change === 'office') f.docs.delete('shared/child/office_2026-11-09');
        if (change === 'evidence') f.docs.get('reports/office_2026-11-09').messages.child.push({ text: '追加メモ' });
        await assert.rejects(f.write(f.request), /変わりました/);
        assert.equal(f.writes.length, 0);
    }
});

test('wrong user, wrong leader and a tie cannot trigger a correction; archive failure cannot change any body', async () => {
    const f = fixture();
    await assert.rejects(f.write({ ...f.request, authorId: 'another' }), /ログイン/);
    await assert.rejects(f.write({ ...f.request, variant: 'legacy' }), /特定できません/);
    const tied = fixture();
    tied.docs.get('shared/child/2026-11-09').tree_comm_text = tied.request.baseCopies.office.text;
    tied.request.baseCopies.legacy.text = tied.request.baseCopies.office.text;
    await assert.rejects(tied.write(tied.request), /特定できません/);
    f.failHistory = true;
    const before = JSON.stringify([...f.docs]);
    await assert.rejects(f.write(f.request), /history denied/);
    assert.equal(JSON.stringify([...f.docs]), before);
    assert.equal(f.writes.length, 0);
});

test('explicit limited-evidence exception still checks current bodies and recomputes the winner', async () => {
    const f = fixture();
    const result = await f.write({ ...f.request, evidenceKey: null, allowLimitedEvidence: true });
    assert.equal(result.status, 'OK');
    assert.equal(f.docs.get('history/office_2026-11-09/event').limitedEvidenceException, true);
    const changed = fixture();
    changed.docs.get('reports/office_2026-11-09').results.child.D = '最新の本文';
    await assert.rejects(changed.write({ ...changed.request, evidenceKey: null, allowLimitedEvidence: true }), /本文が確認後/);
    assert.equal(changed.writes.length, 0);
    const noWinner = fixture();
    noWinner.docs.get('reports/office_2026-11-09').messages = {};
    noWinner.docs.get('reports/office_2026-11-09').globalLog = {};
    await assert.rejects(noWinner.write({ ...noWinner.request, evidenceKey: null, allowLimitedEvidence: true }), /特定できません/);
    assert.equal(noWinner.writes.length, 0);
});
