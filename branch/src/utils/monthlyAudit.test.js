import test from 'node:test';
import assert from 'node:assert/strict';
import { createMonthlyAuditStore, analyzeAuditMonth, auditScopeKey, monthDates, auditMark, rowsWithSharedEvidence, compactAuditReport, hasSharedConflict } from './monthlyAudit.js';

const scope = { projectId: 'project', userId: 'staff', officeId: 'office-A', month: '2026-11' };
const study = '漢字ドリルの新しい漢字をノートに丁寧に書き写しました。';
const anotherStudy = '算数の繰り上がりの筆算に最後まで集中して取り組みました。';
function fixture(cacheData = new Map()) {
    const calls = { report: [], shared: [] };
    const cache = { get: async key => structuredClone(cacheData.get(key)), set: async (key, value) => cacheData.set(key, structuredClone(value)) };
    const f = { calls, cache, cacheData, failDate: null, failVariant: null };
    f.store = createMonthlyAuditStore({ cache, now: () => '2026-11-30T00:00:00Z',
        readReport: async (s, date) => {
            calls.report.push([s.userId, s.officeId, date]);
            if (date === f.failDate) { f.failDate = null; throw new Error('network'); }
            return date.endsWith('-02') ? { children: [{ id: 'child', name: '児童' }], results: { child: { D: study } }, messages: { child: [{ tag: '【ツリープリント】', text: study }] } } : null;
        },
        readShared: async (s, child, date, variant) => {
            calls.shared.push([s.officeId, child, date, variant]);
            if (variant === f.failVariant) { f.failVariant = null; throw new Error('network'); }
            return { text: study };
        }
    });
    return f;
}
const mismatch = { childId: 'child', date: '2026-11-02', status: 'unmatched' };

test('the entire month is loaded once and shared by simultaneous/repeated modal openings', async () => {
    const f = fixture();
    const [first, concurrent] = await Promise.all([f.store.loadMonth(scope), f.store.loadMonth(scope)]);
    assert.equal(f.calls.report.length, 30);
    assert.equal(first.snapshot, concurrent.snapshot);
    const second = await f.store.loadMonth(scope);
    assert.equal(second.source, 'cache');
    assert.equal(second.networkReads, 0);
    assert.equal(f.calls.report.length, 30);
    assert.equal(Object.keys(second.snapshot.reports).length, 30);
    assert.equal(second.snapshot.reports['2026-11-01'].exists, false);
});

test('a new store reuses persisted data after reload without reading Firestore', async () => {
    const first = fixture();
    await first.store.loadMonth(scope);
    const reloaded = fixture(first.cacheData);
    const result = await reloaded.store.loadMonth(scope);
    assert.equal(result.source, 'cache');
    assert.equal(reloaded.calls.report.length, 0);
});

test('partial failures preserve successful days and retry only the missing days', async () => {
    const f = fixture();
    f.failDate = '2026-11-03';
    await assert.rejects(f.store.loadMonth(scope), /2026-11-03/);
    const result = await f.store.loadMonth(scope);
    assert.equal(result.snapshot.complete, true);
    assert.equal(f.calls.report.length, 31);
    assert.equal(f.calls.report.filter(([, , date]) => date === '2026-11-01').length, 1);
    assert.equal(f.calls.report.filter(([, , date]) => date === '2026-11-03').length, 2);
});

test('only explicit refresh rereads the month and cache keys isolate users, offices and projects', async () => {
    const f = fixture();
    await f.store.loadMonth(scope);
    await f.store.loadMonth(scope, { refresh: true });
    assert.equal(f.calls.report.length, 60);
    await f.store.loadMonth({ ...scope, officeId: 'office-B' });
    await f.store.loadMonth({ ...scope, userId: 'other-staff' });
    await f.store.loadMonth({ ...scope, projectId: 'other-project' });
    assert.equal(f.calls.report.length, 150);
    assert.notEqual(auditScopeKey(scope), auditScopeKey({ ...scope, month: '2026-10' }));
});

test('cache failure falls back to memory without repeatedly reading the same month', async () => {
    let reads = 0;
    const store = createMonthlyAuditStore({ cache: { get: async () => { throw new Error('blocked'); }, set: async () => { throw new Error('full'); } },
        readReport: async () => { reads++; return null; }, readShared: async () => null });
    const first = await store.loadMonth(scope);
    assert.equal(first.memoryOnly, true);
    await store.loadMonth(scope);
    assert.equal(reads, 30);
});

test('shared documents are read only for mismatches and cached separately for both ID formats', async () => {
    const f = fixture();
    await assert.rejects(f.store.loadMismatchShared(scope, { ...mismatch, status: 'matched' }), /追加確認/);
    assert.equal(f.calls.shared.length, 0);
    await f.store.loadMismatchShared(scope, mismatch);
    assert.equal(f.calls.shared.length, 2);
    await f.store.loadMismatchShared(scope, mismatch);
    assert.equal(f.calls.shared.length, 2);
    const reloaded = fixture(f.cacheData);
    const restored = await reloaded.store.peekMismatchShared(scope, mismatch);
    assert.equal(restored.legacy.source, 'cache');
    await reloaded.store.loadMismatchShared(scope, mismatch);
    assert.equal(reloaded.calls.shared.length, 0);
    await f.store.loadMismatchShared(scope, mismatch, { refresh: true });
    assert.equal(f.calls.shared.length, 4);
    await assert.rejects(f.store.loadMismatchShared(scope, { ...mismatch, date: '2026-10-31' }), /対象月/);
});

test('when one shared read fails, retry keeps the successful half', async () => {
    const f = fixture();
    f.failVariant = 'office';
    await assert.rejects(f.store.loadMismatchShared(scope, mismatch));
    await f.store.loadMismatchShared(scope, mismatch);
    assert.equal(f.calls.shared.filter(call => call[3] === 'legacy').length, 1);
    assert.equal(f.calls.shared.filter(call => call[3] === 'office').length, 2);
});

test('month boundaries support leap years and reject invalid/missing scope before any read', () => {
    assert.equal(monthDates('2024-02').length, 29);
    assert.equal(monthDates('2026-02').length, 28);
    assert.equal(monthDates('2026-12').at(-1), '2026-12-31');
    assert.throws(() => monthDates('2026-13'));
    assert.throws(() => auditScopeKey({ ...scope, userId: '' }));
});

test('all children are compared locally; symbols prioritize duplicate days and keep missing evidence distinct', () => {
    const reports = {
        a: { date: '2026-11-06', names: { a: '児童A', b: '児童B', c: '児童C' }, texts: { a: study, b: anotherStudy, c: '自由時間に友達と一緒に遊びました。' }, messages: { a: [{ tag: '【学習】', text: study }], b: [{ tag: '【学習】', text: study }], c: [] } },
        b: { date: '2026-11-13', names: {}, texts: { a: study }, messages: { a: [{ tag: '【学習】', text: anotherStudy }] } }
    };
    const rows = analyzeAuditMonth({ reports });
    assert.equal(auditMark(rows.find(row => row.childId === 'a' && row.date === '2026-11-06')), '×');
    assert.equal(auditMark(rows.find(row => row.childId === 'a' && row.date === '2026-11-13')), '×');
    assert.equal(auditMark(rows.find(row => row.childId === 'b')), '△');
    assert.equal(auditMark(rows.find(row => row.childId === 'c')), '—');
    assert.equal(auditMark(), '');
    const single = analyzeAuditMonth({ reports: { a: reports.a } });
    assert.equal(auditMark(single.find(row => row.childId === 'a')), '●');
    assert.equal(single.find(row => row.childId === 'b').duplicateDates.length, 0, 'identical text on another child must not become another-day match');
});

test('additional evidence can reveal a different-day duplicate without changing any saved text', () => {
    const rows = [
        { id: 'a', childId: 'child', date: '2026-11-06', text: study, items: [{ match: 'unmatched' }], duplicateDates: [] },
        { id: 'b', childId: 'child', date: '2026-11-13', text: anotherStudy, items: [{ match: 'unmatched' }], duplicateDates: [] }
    ];
    const before = JSON.stringify(rows);
    const result = rowsWithSharedEvidence(rows, { b: { status: 'ready', data: { legacy: { exists: true, text: study }, office: { exists: false, text: '' } } } });
    assert.deepEqual(result[0].duplicateDates, ['2026-11-13']);
    assert.equal(result[0].duplicateMatches[0].source, 'legacy');
    assert.equal(result[0].duplicateMatches[0].text, study);
    assert.equal(result[0].duplicateMatches[0].differsFromDailyReport, true);
    assert.equal(auditMark(result[0]), '×');
    assert.equal(JSON.stringify(rows), before);
});

test('different report texts matching a chain of shared copies retain the exact source and comparison text', () => {
    const rows = [
        { id: '9', childId: 'child', date: '2026-11-09', text: study, items: [], duplicateDates: [] },
        { id: '13', childId: 'child', date: '2026-11-13', text: anotherStudy, items: [], duplicateDates: [] },
        { id: '11', childId: 'child', date: '2026-11-11', text: 'これは別の活動を記録した日誌の文章であり、他の日とは一致しません。', items: [], duplicateDates: [] }
    ];
    const checked = rowsWithSharedEvidence(rows, {
        '13': { status: 'ready', data: { legacy: { exists: true, text: study, fetchedAt: '2026-11-30T00:00:00Z' }, office: { exists: false, text: '' } } },
        '11': { status: 'ready', data: { legacy: { exists: true, text: anotherStudy }, office: { exists: false, text: '' } } }
    });
    assert.deepEqual(checked[0].duplicateMatches.map(copy => [copy.date, copy.source, copy.text, copy.exact]), [['2026-11-13', 'legacy', study, true]]);
    assert.deepEqual(checked[1].duplicateMatches.map(copy => [copy.date, copy.source, copy.text]), [['2026-11-11', 'legacy', anotherStudy]]);
    assert.equal(checked[0].duplicateMatches[0].differsFromDailyReport, true);
    assert.equal(checked[0].duplicateMatches.some(copy => copy.source === 'report'), false);
    const sameReports = rowsWithSharedEvidence([rows[0], { ...rows[1], text: study }], {});
    assert.equal(sameReports[0].duplicateMatches[0].source, 'report');
    assert.equal(sameReports[0].duplicateMatches[0].differsFromDailyReport, false);
});

test('any chat tag can yield a dot, including one full sentence, but keywords and very short messages cannot', () => {
    const report = compactAuditReport('2026-11-02', { results: { a: { D: study }, b: { D: anotherStudy }, c: { D: study }, d: { D: study } }, messages: {
        a: [{ tag: '【共有】', text: study }], b: [{ text: `${anotherStudy}次回は別の課題も用意します。` }],
        c: [{ tag: '【プログラム】', text: '漢字の授業' }], d: [{ tag: '備考', text: '漢字ドリルを使う時間がありましたが、様子はまだ未記入です。' }]
    } });
    const rows = analyzeAuditMonth({ reports: { '2026-11-02': report } });
    assert.equal(auditMark(rows.find(row => row.childId === 'a')), '●');
    assert.equal(auditMark(rows.find(row => row.childId === 'b')), '●');
    assert.equal(rows.find(row => row.childId === 'b').items[0].match, 'partial');
    assert.equal(auditMark(rows.find(row => row.childId === 'c')), '△');
    assert.equal(auditMark(rows.find(row => row.childId === 'd')), '△');
});

test('diamonds compare same-day report and existing shared bodies exactly, independently of chat/program marks', () => {
    const row = { id: 'a', childId: 'child', date: '2026-11-02', text: study, items: [{ match: 'matched' }], duplicateDates: [], program: { status: 'unmatched' } };
    const checked = (legacy, office = { exists: false, text: '' }) => rowsWithSharedEvidence([row], { a: { status: 'ready', data: { legacy, office } } })[0];
    assert.equal(hasSharedConflict(rowsWithSharedEvidence([row], {})[0]), false);
    assert.equal(rowsWithSharedEvidence([row], {})[0].sharedComparison.status, 'unchecked');
    assert.equal(rowsWithSharedEvidence([row], { a: { status: 'error' } })[0].sharedComparison.status, 'error');
    assert.equal(checked({ exists: false, text: '' }).sharedComparison.status, 'missing');
    assert.equal(hasSharedConflict(checked({ exists: true, text: study })), false);
    assert.equal(checked({ exists: true, text: study }).sharedComparison.status, 'same');
    const conflict = checked({ exists: true, text: anotherStudy });
    assert.equal(hasSharedConflict(conflict), true);
    assert.equal(auditMark(conflict), '●');
    assert.equal(hasSharedConflict(checked({ exists: true, text: study }, { exists: true, text: anotherStudy })), true);
    assert.equal(hasSharedConflict(checked({ exists: true, text: '' })), true);
    assert.equal(hasSharedConflict(checked({ exists: true, text: study + '\n' })), true, 'same literal comparison as editing conflict protection');
    assert.deepEqual(checked({ exists: true, text: anotherStudy }).sharedComparison.copies.map(copy => copy.source), ['legacy']);
});

test('shared conflict checks include fully matched chat rows and reuse each cached copy without extra reads', async () => {
    const f = fixture();
    const matched = { ...mismatch, status: 'matched' };
    assert.equal(await f.store.peekShared(scope, matched), null);
    await f.store.loadShared(scope, matched);
    await f.store.loadShared(scope, matched);
    assert.equal(f.calls.shared.length, 2);
    const reloaded = fixture(f.cacheData);
    assert.ok(await reloaded.store.peekShared(scope, matched));
    await reloaded.store.loadShared(scope, matched);
    assert.equal(reloaded.calls.shared.length, 0);
    await assert.rejects(f.store.loadShared(scope, { ...matched, date: '2026-10-31' }), /対象月/);
});

test('refreshing old correction evidence reads only that day and preserves every other cached day', async () => {
    const f = fixture();
    const loaded = await f.store.loadMonth(scope);
    delete loaded.snapshot.reports['2026-11-02'].allMessages;
    const otherDay = structuredClone(loaded.snapshot.reports['2026-11-01']);
    const [updated, concurrent] = await Promise.all([f.store.refreshDay(scope, '2026-11-02'), f.store.refreshDay(scope, '2026-11-02')]);
    assert.equal(f.calls.report.length, 31);
    assert.equal(updated, concurrent);
    assert.ok(updated.reports['2026-11-02'].allMessages);
    assert.deepEqual(updated.reports['2026-11-01'], otherDay);
    assert.equal(f.calls.shared.length, 0);
    assert.equal((await f.store.loadMonth(scope)).networkReads, 0);
    const reloaded = fixture(f.cacheData);
    assert.ok((await reloaded.store.loadMonth(scope)).snapshot.reports['2026-11-02'].allMessages);
    assert.equal(reloaded.calls.report.length, 0);
    await assert.rejects(f.store.refreshDay(scope, '2026-10-31'), /対象月/);
});

test('failed one-day refresh preserves cached data and never writes any server record', async () => {
    const f = fixture();
    const loaded = await f.store.loadMonth(scope);
    const before = JSON.stringify(loaded.snapshot);
    f.failDate = '2026-11-02';
    await assert.rejects(f.store.refreshDay(scope, '2026-11-02'), /network/);
    assert.equal(JSON.stringify((await f.store.loadMonth(scope)).snapshot), before);
    assert.equal(f.calls.shared.length, 0);
});

test('attendance is separate from residual communication records; old caches remain unknown', () => {
    const present = compactAuditReport('2026-11-06', { children: [{ id: 'child', name: '児童' }], results: { child: { D: study } } });
    const outside = compactAuditReport('2026-11-09', { children: [], results: { child: { D: study } } });
    const absent = compactAuditReport('2026-11-13', { children: [{ id: 'child', isAbsent: true }], results: { child: { D: study } } });
    const waiting = compactAuditReport('2026-11-20', { children: [{ id: 'child', isWaitlist: true }], results: { child: { D: study } } });
    const old = { ...present, date: '2026-11-27' };
    delete old.attendance;
    const rows = analyzeAuditMonth({ reports: { present, outside, absent, waiting, old } });
    assert.deepEqual(rows.map(row => [row.date, row.attendance]), [['2026-11-06', 'regular'], ['2026-11-09', 'unregistered'], ['2026-11-13', 'absent'], ['2026-11-20', 'waitlist'], ['2026-11-27', 'unknown']]);
    assert.equal(rows.find(row => row.date === '2026-11-09').text, study);
    assert.equal(auditMark(rows.find(row => row.date === '2026-11-09')), '×', 'unregistered-day evidence stays visible for investigation');
});
