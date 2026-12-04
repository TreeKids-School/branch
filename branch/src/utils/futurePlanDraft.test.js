import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreFuturePlanDraft } from './futurePlanDraft.js';

test('a future-plan draft reopens with its original editing revision, including an intentional empty plan', () => {
    const draft = { futurePlan: '', baseFuturePlan: '元の予定', expectedRevision: 3 };
    assert.deepEqual(restoreFuturePlanDraft(draft, '元の予定', 3), { text: '', base: '元の予定', revision: 3, needsReview: false });
});
test('a newer saved plan is retained as a comparison instead of becoming an old draft baseline', () => {
    assert.deepEqual(restoreFuturePlanDraft({ futurePlan: '下書き', baseFuturePlan: '元の予定', expectedRevision: 3 }, '別画面の予定', 4), { text: '下書き', base: '元の予定', revision: 3, needsReview: true });
});
test('a saved or clean local plan never replaces a newer saved plan on reopening', () => {
    assert.equal(restoreFuturePlanDraft({ futurePlan: '元の予定', baseFuturePlan: '元の予定', expectedRevision: 3 }, '新しい予定', 4), null);
    assert.equal(restoreFuturePlanDraft({ futurePlan: '保存済み' }, '保存済み', 4), null);
});
test('an unversioned future-plan draft requires review and cannot acquire the latest version number', () => {
    const result = restoreFuturePlanDraft({ futurePlan: '古い下書き' }, '新しい予定', 4);
    assert.equal(result.needsReview, true); assert.equal(result.revision, 0);
});
