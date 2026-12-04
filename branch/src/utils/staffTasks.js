const completed = new Set(['completed', 'done', 'cancelled', 'canceled', 'archived']);
export const isPendingTask = task => !completed.has(task.status);
const validDate = value => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

// Ownership comes from the staff document path. Never infer an assignee from a
// name in the task title or use the daily transport/staff assignment instead.
export function normalizeStaffTasks(records, { officeId, month }) {
    return records.flatMap(({ ownerId, id, data }) => {
        if (!data || data.officeId !== officeId || !validDate(data.date) || data.date.slice(0, 7) !== month) return [];
        if (data.planMonth && data.planMonth !== month) return [];
        const mismatch = !!data.staffId && data.staffId !== ownerId;
        return [{ id: `${ownerId}/${id}`, taskId: id, staffId: ownerId,
            childId: typeof data.childId === 'string' ? data.childId : '', childName: data.childName || '',
            title: data.title || '名称のないタスク', date: data.date, officeId,
            type: data.type || '', status: data.status || 'pending', sourceApp: data.sourceApp || '',
            href: safeTaskHref(data.href), assignmentMismatch: mismatch }];
    }).sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title, 'ja') || a.id.localeCompare(b.id));
}
export function safeTaskHref(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password && ['test-syorui.web.app', 'file-kanri.web.app'].includes(url.hostname) ? url.href : '';
    } catch { return ''; }
}
export function futurePlanAssignees(tasks, { officeId, date, childId }) {
    const ids = new Set();
    return tasks.filter(task => {
        if (task.officeId !== officeId || task.date !== date || task.childId !== childId || task.type !== 'future_plan_required' || task.assignmentMismatch || !isPendingTask(task) || ids.has(task.staffId)) return false;
        ids.add(task.staffId); return true;
    });
}

// One bounded read per staff/month, shared by the table and menu. Date changes
// within a month and filtering never reread. Refresh is an explicit user action.
export function createStaffTaskStore({ readStaffTasks }) {
    const memory = new Map(), pending = new Map(), generations = new Map();
    return {
        load(scope, staffIds, { refresh = false } = {}) {
            const ids = [...new Set(staffIds)].sort();
            if (!scope.userId || !scope.projectId || !scope.officeId || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(scope.month)) return Promise.reject(new Error('ログイン・事業所・対象月を確認してください。'));
            const key = JSON.stringify([scope.projectId, scope.userId, scope.officeId, scope.month, ids]);
            if (!refresh && pending.has(key)) return pending.get(key);
            if (!refresh && memory.has(key)) return Promise.resolve(memory.get(key));
            const generation = (generations.get(key) || 0) + 1; generations.set(key, generation);
            const request = Promise.all(ids.map(async ownerId => (await readStaffTasks(ownerId, scope.month)).map(item => ({ ...item, ownerId }))))
                .then(results => {
                    const value = { tasks: normalizeStaffTasks(results.flat(), scope), fetchedAt: new Date().toISOString() };
                    if (generations.get(key) === generation) memory.set(key, value);
                    return value;
                }).finally(() => { if (pending.get(key) === request) pending.delete(key); });
            pending.set(key, request); return request;
        },
        clear() { memory.clear(); pending.clear(); generations.clear(); }
    };
}
