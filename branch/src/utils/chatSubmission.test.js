import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatSubmission, isChatSendShortcut, sameChatDraft } from './chatSubmission.js';

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function composer() {
    const request = deferred();
    let draft = { childId: 'child', date: '2026-11-06', text: '入力中の文章', tags: ['【学習】'] };
    const pending = [], errors = [], sent = [];
    const send = createChatSubmission({
        getDraft: () => draft,
        save: value => { sent.push(value); return request.promise; },
        onPending: value => pending.push(value),
        onError: error => errors.push(error),
        onSuccess: saved => { if (sameChatDraft(draft, saved)) draft = { ...draft, text: '', tags: [] }; }
    });
    return { request, send, pending, errors, sent, get draft() { return draft; }, set draft(value) { draft = value; } };
}

test('keeps text and tags until storage confirms success', async () => {
    const c = composer();
    const sending = c.send();
    assert.equal(c.draft.text, '入力中の文章');
    assert.deepEqual(c.pending, [true]);
    c.request.resolve();
    assert.equal(await sending, true);
    assert.equal(c.draft.text, '');
    assert.deepEqual(c.draft.tags, []);
    assert.deepEqual(c.pending, [true, false]);
});

test('failed save retains the entire draft and reports failure', async () => {
    const c = composer();
    const original = structuredClone(c.draft);
    const sending = c.send();
    c.request.reject(new Error('quota exceeded'));
    assert.equal(await sending, false);
    assert.deepEqual(c.draft, original);
    assert.equal(c.errors.length, 1);
    assert.deepEqual(c.pending, [true, false]);
});

test('rapid clicks and shortcut repeats cannot submit twice while pending', async () => {
    const c = composer();
    const first = c.send();
    assert.equal(await c.send(), false);
    assert.equal(c.sent.length, 1);
    c.request.resolve();
    await first;
});

test('successful send preserves new typing, tag changes, child changes and date changes', async () => {
    for (const change of [{ text: '保存中に追加した文章' }, { tags: ['【備考】'] }, { childId: 'other' }, { date: '2026-11-07' }, { officeId: 'other-office' }]) {
        const c = composer();
        const sending = c.send();
        c.draft = { ...c.draft, ...change };
        const nextDraft = structuredClone(c.draft);
        c.request.resolve();
        await sending;
        assert.deepEqual(c.draft, nextDraft);
    }
});

test('Japanese composition and empty text cannot trigger a send', async () => {
    const c = composer();
    c.draft = { ...c.draft, composing: true };
    assert.equal(await c.send(), false);
    c.draft = { ...c.draft, composing: false, text: '  ' };
    assert.equal(await c.send(), false);
    assert.equal(c.sent.length, 0);
});

test('IME Enter and key repeat are ignored; deliberate Ctrl/Command Enter still sends', () => {
    const shortcut = { key: 'Enter', ctrlKey: true };
    assert.equal(isChatSendShortcut(shortcut), true);
    assert.equal(isChatSendShortcut({ key: 'Enter', metaKey: true }), true);
    for (const extra of [{ isComposing: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }, { nativeEvent: { keyCode: 229 } }, { repeat: true }]) {
        assert.equal(isChatSendShortcut({ ...shortcut, ...extra }), false);
    }
    assert.equal(isChatSendShortcut({ key: 'Enter' }), false);
});
