import test from 'node:test';
import assert from 'node:assert/strict';
import { compareStudyHistory, compareStudyMessage, learningMessages } from './studyComparison.js';

const memo = text => ({ text, tag: '【学習】' });
const ready = messages => ({ status: 'ready', messages });
const firstText = '漢字ドリルの新しい漢字をノートに丁寧に書き写しました。';
const secondText = '算数の繰り上がりの筆算に最後まで集中して取り組みました。';

test('study tags support legacy prefixes, multiple tags and arrays without including program-only memos', () => {
    const found = learningMessages([
        { text: firstText, tag: '【宿題】 【共有】' },
        { text: firstText, tag: ['【プリント】', '【プログラム】'] },
        { text: `【ツリー式学習】${firstText}` },
        { text: firstText, tag: '【プログラム】' },
        null
    ]);
    assert.equal(found.length, 3);
});

test('tree print and tree learning are evidence with bracketed, plain, array and legacy text tags', () => {
    const messages = [
        { text: firstText, tag: '【ツリープリント】' },
        { text: firstText, tag: '【ツリー式学習】' },
        { text: firstText, tag: ['【共有】', 'ツリープリント'] },
        { text: firstText, tag: 'ツリー式学習' },
        { text: `【ツリープリント】${firstText}` }
    ];
    const result = compareStudyHistory([{ date: 'day', text: firstText }], { day: ready(messages) });
    assert.equal(result.day.items.length, 5);
    assert.equal(result.day.status, 'matched');
    assert.ok(result.day.items.every(item => item.match === 'matched'));
});

test('full comparison tolerates formatting but preserves meaningful digits', () => {
    assert.equal(compareStudyMessage('【学習】漢字ドリルの１２番を、丁寧に書きました。', '今日は漢字ドリルの12番を丁寧に書きました！'), 'matched');
    assert.equal(compareStudyMessage('漢字ドリルの12番を丁寧に書きました。', '漢字ドリルの13番を丁寧に書きました。'), 'unmatched');
    assert.equal(compareStudyMessage('宿題なし', '宿題なし'), 'short');
});

test('matching one sentence is partial, while a shared keyword is insufficient', () => {
    assert.equal(compareStudyMessage(`${firstText}\n${secondText}`, `こんにちは。${firstText}`), 'partial');
    assert.equal(compareStudyMessage(firstText, '漢字ドリルを頑張りました。'), 'unmatched');
});

test('crossed newsletters identify both candidate dates without moving or changing records', () => {
    const records = [{ date: '2026-11-25', text: secondText }, { date: '2026-11-27', text: firstText }];
    const evidence = { '2026-11-25': ready([memo(firstText)]), '2026-11-27': ready([memo(secondText)]) };
    const before = JSON.stringify({ records, evidence });
    const result = compareStudyHistory(records, evidence);
    assert.equal(result['2026-11-25'].status, 'unmatched');
    assert.deepEqual(result['2026-11-25'].items[0].otherDates, ['2026-11-27']);
    assert.deepEqual(result['2026-11-27'].incomingDates, ['2026-11-25']);
    assert.equal(JSON.stringify({ records, evidence }), before);
});

test('same text on several days remains a same-day match, not a confirmed date error', () => {
    const records = [{ date: '2026-11-25', text: firstText }, { date: '2026-11-27', text: firstText }];
    const result = compareStudyHistory(records, { '2026-11-25': ready([memo(firstText)]) });
    assert.equal(result['2026-11-25'].status, 'matched');
    assert.deepEqual(result['2026-11-25'].items[0].otherDates, ['2026-11-27']);
});

test('missing, failed and short evidence cannot be reported as a confirmed match', () => {
    const records = ['a', 'b', 'c', 'd'].map(date => ({ date, text: firstText }));
    const result = compareStudyHistory(records, { a: ready([]), b: { status: 'error' }, c: ready([memo('宿題なし')]) });
    assert.equal(result.a.status, 'no-memos');
    assert.equal(result.b.status, 'unchecked');
    assert.equal(result.c.status, 'short');
    assert.equal(result.d.status, 'unchecked');
});

test('several memos with only one reflected in the newsletter produce a partial result', () => {
    const result = compareStudyHistory([{ date: 'day', text: firstText }], { day: ready([memo(firstText), memo(secondText)]) });
    assert.equal(result.day.status, 'partial');
});

test('duplicate newsletters show their date even before the other day has been checked', () => {
    const records = [{ date: '2026-11-06', text: firstText }, { date: '2026-11-13', text: firstText }];
    const result = compareStudyHistory(records, { '2026-11-06': ready([memo(firstText)]) });
    assert.equal(result['2026-11-06'].status, 'matched');
    assert.equal(result['2026-11-13'].status, 'unchecked');
    assert.deepEqual(result['2026-11-13'].duplicateDates, ['2026-11-06']);
    assert.deepEqual(result['2026-11-13'].incomingDates, ['2026-11-06']);
});

test('other-date search includes dates outside the currently displayed page without implying same-day correctness', () => {
    const result = compareStudyHistory([{ date: '2026-11-13', text: firstText }],
        { '2026-11-13': ready([memo(secondText)]) }, [{ date: '2026-11-06', text: firstText }]);
    assert.equal(result['2026-11-13'].status, 'unmatched');
    assert.deepEqual(result['2026-11-13'].duplicateDates, ['2026-11-06']);
});

test('different lesson names inside brackets are not discarded as formatting', () => {
    const result = compareStudyHistory([{ date: 'a', text: '【漢字練習】今日は最後まで集中して取り組みました。' }], {},
        [{ date: 'b', text: '【算数練習】今日は最後まで集中して取り組みました。' }]);
    assert.deepEqual(result.a.duplicateDates, []);
});
