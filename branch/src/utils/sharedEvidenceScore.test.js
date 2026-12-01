import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreSharedCopies } from './sharedEvidenceScore.js';

const memo = '宿題では九九の六の段を読み上げ、計算プリントに取り組みました。';
const program = 'テープを貼り合わせて色とりどりのシールを作りました。';
const report = { allMessages: { child: [{ text: memo }], other: [{ text: '別の児童の記録が混ざらないように確認します。' }] }, programs: [{ title: '工作', text: program }] };
const copy = text => ({ exists: true, text });

test('highlights the copy with more same-day memo/program evidence and leaves source data unchanged', () => {
    const copies = { legacy: copy(memo), office: copy(memo + program) };
    const before = JSON.stringify({ report, copies });
    const result = scoreSharedCopies(report, 'child', copies);
    assert.equal(result.leader, 'office');
    assert.equal(result.copies.legacy.count, 1);
    assert.equal(result.copies.office.count, 2);
    assert.equal(result.copies.office.total, 2);
    assert.equal(result.copies.office.memoCount, 1);
    assert.equal(result.copies.office.programCount, 1);
    assert.equal(JSON.stringify({ report, copies }), before);
});

test('ties, absent copies and missing/short evidence never pick a winner', () => {
    const tied = scoreSharedCopies(report, 'child', { legacy: copy(memo), office: copy(program) });
    assert.equal(tied.leader, null);
    assert.equal(tied.tied, true);
    const absent = scoreSharedCopies(report, 'child', { legacy: copy(memo), office: { exists: false, text: '' } });
    assert.equal(absent.leader, null);
    assert.equal(absent.tied, false);
    const noEvidence = scoreSharedCopies({ allMessages: { child: [{ text: 'はい' }] }, programs: [{ title: '工作', text: '' }] }, 'child', { legacy: copy(memo), office: copy(program) });
    assert.equal(noEvidence.noEvidence, true);
    assert.equal(noEvidence.leader, null);
    assert.equal(noEvidence.tied, false);
});

test('repeated sentences count once and repeated memo/program text is deduplicated from combined totals', () => {
    const result = scoreSharedCopies({ allMessages: { child: [{ text: memo }, { text: memo }] }, programs: [{ text: memo }] }, 'child', { legacy: copy(memo + memo), office: copy('別の活動でした。') });
    assert.equal(result.copies.legacy.count, 1);
    assert.equal(result.copies.legacy.total, 1);
    assert.equal(result.copies.legacy.memoCount, 1);
    assert.equal(result.copies.legacy.programCount, 1);
});

test('uses the same full/sentence matching rules as the table and reports limited old caches', () => {
    const result = scoreSharedCopies({ messages: { child: [{ text: memo + '次回の課題は別に用意します。' }] } }, 'child', { legacy: copy(memo), office: copy('九九と宿題をしました。') });
    assert.equal(result.leader, 'legacy');
    assert.equal(result.copies.legacy.items[0].match, 'partial');
    assert.equal(result.limited, true);
});
