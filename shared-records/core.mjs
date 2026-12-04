export class GatewayError extends Error {
    constructor(code, message, details = {}) { super(message); this.code = code; this.details = details; }
}
const error = (code, message, details) => { throw new GatewayError(code, message, details); };
export const FIELD_TYPES = Object.freeze({ body: 'string', futurePlan: 'string', resultInfo: 'string',
    supportContent: 'array', transportTime: 'string', endTime: 'string', pickupLocation: 'string', notes: 'string',
    isCompleted: 'boolean', sentChecked: 'boolean', isVerified: 'boolean', staffName: 'string' });
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
export function scopeKey(scope) {
    if (!plain(scope) || Object.keys(scope).sort().join(',') !== 'childId,date,officeId' ||
        !['officeId', 'childId'].every(key => typeof scope[key] === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(scope[key])) ||
        !/^20\d{2}-(0[1-9]|1[0-2])-\d{2}$/.test(scope.date)) error('invalid-scope', '事業所・児童・日付を確認してください。');
    const date = new Date(`${scope.date}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== scope.date) error('invalid-scope', '存在しない日付です。');
    return `${scope.officeId}~${scope.childId}~${scope.date}`;
}
export function validatePatch(patch) {
    if (!plain(patch) || !Object.keys(patch).length) error('invalid-patch', '変更した項目を指定してください。');
    for (const [key, value] of Object.entries(patch)) {
        if (!Object.hasOwn(FIELD_TYPES, key)) error('invalid-patch', `この窓口で変更できない項目です：${key}`);
        if (FIELD_TYPES[key] === 'array' ? !Array.isArray(value) || value.some(item => typeof item !== 'string') : typeof value !== FIELD_TYPES[key]) error('invalid-patch', `項目の形式が違います：${key}`);
        if (JSON.stringify(value).length > 100000) error('invalid-patch', '入力が長すぎます。');
    }
    return structuredClone(patch);
}
const stable = value => Array.isArray(value) ? value.map(stable) : plain(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
export const sameValue = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
export function changedFields(base, next) {
    const patch = {};
    for (const [key, value] of Object.entries(next)) if (!sameValue(base[key], value)) patch[key] = value;
    return patch;
}

// The repository must commit canonical data, history and the operation receipt
// atomically. Clients cannot select timestamps, revisions, or archive contents.
export function createGateway(repository, { now = () => new Date().toISOString() } = {}) {
    return {
        async read(scope, principal) {
            const key = scopeKey(scope);
            await repository.authorize(principal, scope, 'read');
            return repository.read(key);
        },
        async execute(command, principal) {
            if (!plain(command) || Object.keys(command).some(key => !['scope', 'expectedRevision', 'requestId', 'patch', 'app'].includes(key))) error('invalid-command', '保存要求の形式が違います。');
            const key = scopeKey(command.scope);
            if (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0 ||
                !/^[A-Za-z0-9_-]{8,100}$/.test(command.requestId || '') || !['diary', 'documents'].includes(command.app)) error('invalid-command', '版番号・受付番号・アプリ名が必要です。');
            const patch = validatePatch(command.patch);
            await repository.authorize(principal, command.scope, 'write');
            const signature = JSON.stringify(stable({ ...command, patch, actor: principal.id }));
            return repository.atomic(async transaction => {
                const receipt = await transaction.receipt(command.requestId);
                if (receipt) {
                    if (receipt.signature !== signature) error('request-id-reused', '同じ受付番号で異なる保存はできません。');
                    return structuredClone(receipt.result);
                }
                const current = await transaction.record(key);
                if (current && !sameValue(current.scope, command.scope)) error('invalid-scope', '正本の保存先が一致しません。');
                const revision = current?.revision || 0;
                if (revision !== command.expectedRevision) error('revision-conflict', '他の保存で版番号が変わりました。入力は残しています。', { latest: current, expectedRevision: command.expectedRevision });
                const changes = changedFields(current?.fields || {}, patch);
                const result = Object.keys(changes).length ? { scope: structuredClone(command.scope), revision: revision + 1,
                    fields: { ...current?.fields, ...changes }, updatedAt: now(), updatedBy: principal.id, sourceApp: command.app, requestId: command.requestId } : current;
                if (Object.keys(changes).length) {
                    await transaction.history(key, { requestId: command.requestId, revision: result.revision, app: command.app,
                        actor: principal.id, timestamp: result.updatedAt, changed: Object.keys(changes), before: current, after: result });
                    await transaction.write(key, result);
                }
                await transaction.remember(command.requestId, { signature, result });
                return structuredClone(result);
            });
        }
    };
}
