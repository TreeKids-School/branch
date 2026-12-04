import { GatewayError } from './core.mjs';

// All application-specific field names end here. Neither adapter accepts a
// monthly report map, another child, a date copied from the current screen,
// a client-chosen revision, nor an implicit update to the communication body.
const DIARY_FIELDS = { D: 'body', futurePlan: 'futurePlan', staffName: 'staffName', isCompleted: 'isCompleted', sentChecked: 'sentChecked' };
const TABLE_FIELDS = { transportTime: 'transportTime', endTime: 'endTime', pickupLocation: 'pickupLocation', notes: 'notes' };
const DOCUMENT_FIELDS = { externalInfo: 'body', futurePlan: 'futurePlan', resultInfo: 'resultInfo', supportContent: 'supportContent', isVerified: 'isVerified' };
const queues = new WeakMap();
// A time edit and an autosave can originate in different controls on the same
// screen. Serialize their network operations, while editing stays immediate.
function saveFields(session, fields) {
    const previous = queues.get(session) || Promise.resolve();
    const work = previous.catch(() => {}).then(async () => {
        if (session.view().pending) await session.save(fields); // resolve a prior uncertain receipt first
        return session.save(fields);
    });
    queues.set(session, work);
    return work;
}
function convert(patch, map) {
    if (!patch || Array.isArray(patch) || typeof patch !== 'object') throw new GatewayError('invalid-patch', '変更した項目だけ指定してください。');
    const result = {};
    for (const [key, value] of Object.entries(patch)) {
        if (!Object.hasOwn(map, key)) throw new GatewayError('invalid-patch', `この更新では送れない項目です：${key}`);
        result[map[key]] = value;
    }
    return result;
}
export function diaryAdapter(session) {
    return {
        result() {
            const value = session.view(), fields = value.conflict?.fields || value.base?.fields || {};
            const ownFutureEdit = value.draft.futurePlan !== value.base?.fields.futurePlan;
            return { D: fields.body || '', futurePlan: value.conflict && ownFutureEdit ? value.base?.fields.futurePlan || '' : fields.futurePlan || '', isCompleted: !!fields.isCompleted, __revision: value.base?.revision || 0 };
        },
        async saveTree(childId, patch, context) {
            if (childId !== session.scope.childId || context.date !== session.scope.date || context.officeId !== session.scope.officeId) throw new GatewayError('scope-changed', '編集を開始した児童・日付と保存先が異なります。');
            if (session.view().conflict) {
                if (!context.alternatives) {
                    const latest = session.view().conflict;
                    const error = new GatewayError('communication-conflict', '他の保存がありました。両方の本文を確認してください。', { reportD: latest.fields.body || '', sharedD: latest.fields.body || '' });
                    throw error;
                }
                session.resolveKeepDraft();
            }
            const changes = convert(patch, DIARY_FIELDS);
            session.edit(changes);
            try { await saveFields(session, Object.keys(changes)); }
            catch (error) {
                if (error.code === 'revision-conflict') {
                    const latest = error.details.latest;
                    throw new GatewayError('communication-conflict', error.message, { reportD: latest.fields.body || '', sharedD: latest.fields.body || '' });
                }
                throw error;
            }
            return this.result();
        },
        async saveTable(patch) { const changes = convert(patch, TABLE_FIELDS); session.edit(changes); return saveFields(session, Object.keys(changes)); }
    };
}
export function documentsAdapter(session) {
    return {
        content() { const value = session.view().draft; return { externalInfo: value.body || '', futurePlan: value.futurePlan || '', resultInfo: value.resultInfo || '', supportContent: value.supportContent || [], isVerified: !!value.isVerified }; },
        editContent(patch) { return session.edit(convert(patch, DOCUMENT_FIELDS)); },
        async save() { return saveFields(session, Object.values(DOCUMENT_FIELDS)); }
    };
}
