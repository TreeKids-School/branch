import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStaffTasks, futurePlanAssignees, createStaffTaskStore, safeTaskHref } from './staffTasks.js';

const scope = { projectId: 'project', userId: 'viewer', officeId: 'office', month: '2026-12' };
const task = (patch = {}, ownerId = 'staff-a') => ({ ownerId, id: 'task-id', data: { officeId: 'office', planMonth: '2026-12', date: '2026-12-04', staffId: ownerId, childId: 'child-a', type: 'future_plan_required', status: 'pending', title: '今後の予定を入力', ...patch } });

test('future-plan icons require the same office, exact date, child, task type and pending assignee', () => {
    const records = [task(), task({}, 'staff-b'), task({ staffId: 'other' }), task({ date: '2026-12-05' }), task({ childId: 'child-b' }), task({ type: 'other_task' }), task({ status: 'completed' }), task({ officeId: 'other-office' }), task({ date: '2026-11-04' }), task({ date: '2026-12-32' }), task({ planMonth: '2026-11' }), task({}, 'staff-a')];
    const tasks = normalizeStaffTasks(records, scope);
    assert.deepEqual(futurePlanAssignees(tasks, { officeId: 'office', date: '2026-12-04', childId: 'child-a' }).map(value => value.staffId), ['staff-a', 'staff-b']);
    assert.equal(tasks.find(item => item.assignmentMismatch)?.staffId, 'staff-a');
    assert.equal(futurePlanAssignees(tasks, { officeId: 'office', date: '2026-12-03', childId: 'child-a' }).length, 0);
});

test('task links cannot execute scripts or send the user to an unrelated destination', () => {
    assert.equal(safeTaskHref('javascript:alert(1)'), ''); assert.equal(safeTaskHref('https://evil.example/child'), '');
    assert.equal(safeTaskHref('https://user:pass@test-syorui.web.app/child'), '');
    assert.equal(safeTaskHref('https://test-syorui.web.app/children/child/support-plan/2026-12'), 'https://test-syorui.web.app/children/child/support-plan/2026-12');
});

test('menu, table and repeated dates share one monthly read per staff; explicit refresh reads once again', async () => {
    const reads = [];
    const store = createStaffTaskStore({ readStaffTasks: async (id, month) => { reads.push([id, month]); const value = task({}, id); return [{ id: value.id, data: value.data }]; } });
    const a = store.load(scope, ['staff-b', 'staff-a', 'staff-a']), b = store.load(scope, ['staff-a', 'staff-b']);
    assert.equal(a, b); const value = await a; assert.equal(value.tasks.length, 2); assert.equal(reads.length, 2);
    assert.equal(await store.load(scope, ['staff-b', 'staff-a']), value); assert.equal(reads.length, 2);
    await store.load(scope, ['staff-a', 'staff-b'], { refresh: true }); assert.equal(reads.length, 4);
    await store.load({ ...scope, officeId: 'other' }, ['staff-a', 'staff-b']); assert.equal(reads.length, 6);
});

test('a failed read is not presented as no tasks and a retry can succeed', async () => {
    let fail = true;
    const store = createStaffTaskStore({ readStaffTasks: async () => { if (fail) throw new Error('read limit'); return []; } });
    await assert.rejects(store.load(scope, ['staff-a']), /read limit/);
    fail = false; assert.deepEqual((await store.load(scope, ['staff-a'])).tasks, []);
    await assert.rejects(store.load({ ...scope, userId: '' }, ['staff-a']), /ログイン/);
});

test('an older request cannot replace a manually refreshed result, and other consumers wait for refresh', async () => {
    const resolves = [];
    const store = createStaffTaskStore({ readStaffTasks: () => new Promise(resolve => resolves.push(resolve)) });
    const old = store.load(scope, ['staff-a']), fresh = store.load(scope, ['staff-a'], { refresh: true });
    assert.equal(store.load(scope, ['staff-a']), fresh);
    resolves[1]([{ id: 'new', data: task({ title: '新しい担当情報' }).data }]); const latest = await fresh;
    resolves[0]([{ id: 'old', data: task().data }]); await old;
    assert.equal(await store.load(scope, ['staff-a']), latest);
});
