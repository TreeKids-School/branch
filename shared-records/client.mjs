import { changedFields, scopeKey, sameValue, GatewayError } from './core.mjs';

// One session per open child/date/editor. Scope is immutable, not read from the
// currently selected date when an asynchronous request completes.
export function createEditorSession({ scope, app, transport, requestId = () => crypto.randomUUID(), storage, storageKey = '', initialRecord }) {
    const identity = Object.freeze(structuredClone(scope));
    const key = `shared-draft-v1:${app}:${scopeKey(identity)}:${storageKey}`;
    let base = null, draft = {}, pending = null, loaded = false, conflict = null, disposed = false, alternatives = [];
    const persist = () => storage?.setItem(key, JSON.stringify({ base, draft, pending, conflict, alternatives }));
    const view = () => structuredClone({ scope: identity, base, draft, pending: !!pending, loaded, conflict,
        dirty: !sameValue(base?.fields || {}, draft), disposed, alternatives });
    return {
        scope: identity, view,
        async load() {
            const latest = initialRecord === undefined ? await transport.read(identity) : structuredClone(initialRecord);
            if (latest && (!sameValue(latest.scope, identity) || !Number.isSafeInteger(latest.revision) || latest.revision < 1)) throw new GatewayError('invalid-response', '取得結果の日付・児童・版番号が一致しません。');
            if (disposed) return view();
            const savedText = storage?.getItem(key);
            const saved = savedText ? JSON.parse(savedText) : null;
            if (saved && ((saved.base && !sameValue(saved.base.scope, identity)) ||
                (saved.pending && (!sameValue(saved.pending.scope, identity) || saved.pending.app !== app)))) throw new GatewayError('invalid-draft', '保持した下書きの日付・児童が一致しません。自動復元を止めました。');
            alternatives = saved?.alternatives || [];
            if (saved && (!sameValue(saved.base?.fields || {}, saved.draft) || saved.pending)) {
                base = saved.base; draft = saved.draft; pending = saved.pending; conflict = latest?.revision !== base?.revision ? latest : saved.conflict;
            } else { base = latest; draft = structuredClone(latest?.fields || {}); }
            loaded = true; persist(); return view();
        },
        edit(patch) {
            if (!loaded || disposed) throw new GatewayError('editor-busy', '読込の完了を待ってください。');
            draft = { ...draft, ...structuredClone(patch) }; persist(); return view();
        },
        async save(fields) {
            if (!loaded || disposed) throw new GatewayError('editor-not-ready', '対象日の読込が完了していません。');
            if (!pending) {
                const dirty = changedFields(base?.fields || {}, draft);
                const patch = fields ? Object.fromEntries(Object.entries(dirty).filter(([key]) => fields.includes(key))) : dirty;
                if (!Object.keys(patch).length) return view();
                pending = { scope: identity, app, expectedRevision: base?.revision || 0, requestId: requestId(), patch };
                // Never send if retaining the draft/receipt ID failed.
            }
            persist();
            const command = structuredClone(pending);
            try {
                const result = await transport.save(command);
                if (!result || !sameValue(result.scope, identity) || !Number.isSafeInteger(result.revision) || result.revision < command.expectedRevision) throw new GatewayError('invalid-response', '保存結果の日付・版番号が一致しません。');
                if (pending?.requestId !== command.requestId) return view();
                const newTyping = changedFields({ ...base?.fields, ...command.patch }, draft);
                const newer = conflict && conflict.revision > result.revision ? conflict : null;
                base = result; draft = { ...structuredClone(result.fields), ...newTyping }; pending = null; conflict = newer;
                if (newer && !Object.keys(newTyping).length) { base = newer; draft = structuredClone(newer.fields); conflict = null; }
                persist(); return view();
            } catch (error) {
                if (error.code === 'revision-conflict') { conflict = error.details.latest; pending = null; persist(); }
                // Other failures keep the original receipt ID for safe retry.
                throw error;
            }
        },
        resolveKeepDraft() {
            if (!conflict || pending || disposed) throw new GatewayError('invalid-resolution', '比較する最新版がありません。');
            for (const value of [draft, base?.fields, conflict.fields]) if (value && !alternatives.some(item => sameValue(item, value))) alternatives.push(structuredClone(value));
            const edits = changedFields(base?.fields || {}, draft);
            base = structuredClone(conflict); draft = { ...base.fields, ...edits }; conflict = null; persist(); return view();
        },
        resolveUseLatest() {
            if (!conflict || pending || disposed) throw new GatewayError('invalid-resolution', '比較する最新版がありません。');
            for (const value of [draft, base?.fields, conflict.fields]) if (value && !alternatives.some(item => sameValue(item, value))) alternatives.push(structuredClone(value));
            base = structuredClone(conflict); draft = structuredClone(base.fields); conflict = null; persist(); return view();
        },
        acceptLatest(latest) {
            if (!loaded || disposed || !latest || !sameValue(latest.scope, identity)) return view();
            if (latest.revision <= Math.max(base?.revision || 0, conflict?.revision || 0) || (pending && pending.requestId === latest.requestId)) return view();
            if (!pending && sameValue(base?.fields || {}, draft)) { base = structuredClone(latest); draft = structuredClone(latest.fields); }
            else conflict = structuredClone(latest);
            persist(); return view();
        },
        dispose() { disposed = true; }
    };
}

export function localTransport({ app, baseUrl = '' }) {
    const request = async (path, options = {}) => {
        const response = await fetch(`${baseUrl}/api/${app}/${path}`, { ...options, headers: { 'Content-Type': 'application/json', 'X-Local-Gateway': '1' } });
        const value = await response.json();
        if (!response.ok) throw new GatewayError(value.code, value.message, value.details);
        return value;
    };
    const watch = (path, receive, failed) => {
            const controller = new AbortController();
            (async () => {
                const response = await fetch(`${baseUrl}/api/${app}/${path}`, { signal: controller.signal, headers: { 'X-Local-Gateway': '1' } });
                if (!response.ok) throw new Error('変更通知に接続できません。保存時の版番号確認は引き続き行います。');
                const reader = response.body.getReader(), decoder = new TextDecoder();
                let buffer = '';
                while (true) {
                    const chunk = await reader.read(); if (chunk.done) break;
                    buffer += decoder.decode(chunk.value, { stream: true });
                    let boundary;
                    while ((boundary = buffer.indexOf('\n')) >= 0) {
                        const line = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 1);
                        if (line.trim()) receive(JSON.parse(line));
                    }
                }
            })().catch(error => { if (error.name !== 'AbortError') failed?.(error); });
            return () => controller.abort();
        };
    return { read: scope => request(`record?scope=${encodeURIComponent(JSON.stringify(scope))}`),
        month: selection => request(`month?selection=${encodeURIComponent(JSON.stringify(selection))}`),
        watch: (scope, receive, failed) => watch(`events?scope=${encodeURIComponent(JSON.stringify(scope))}`, receive, failed),
        watchMonth: (selection, receive, failed) => watch(`month-events?selection=${encodeURIComponent(JSON.stringify(selection))}`, receive, failed),
        save: command => request('command', { method: 'POST', body: JSON.stringify(command) }) };
}
