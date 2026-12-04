import http from 'node:http';
import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGateway, scopeKey, GatewayError } from '../shared-records/core.mjs';
import { createLocalRepository } from '../shared-records/localRepository.mjs';
import { monthSelection } from '../shared-records/monthEditor.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const stateFile = join(root, '.state', 'gateway.json');
const demoScope = { officeId: 'demo-office', childId: 'demo-child', date: '2026-12-01' };
let initial;
try { initial = JSON.parse(await readFile(stateFile, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const seed = initial?.records ? Object.entries(initial.records) : [
    [scopeKey(demoScope), { scope: demoScope, revision: 1, fields: { body: '今日は計算プリントと折り紙に取り組みました。', futurePlan: '次回も集中して取り組める環境を整えます。', resultInfo: '最後まで落ち着いて活動できました。', supportContent: [], transportTime: '14:30', endTime: '17:00', isCompleted: false }, sourceApp: 'fixture', updatedAt: new Date().toISOString(), updatedBy: 'local-fixture' }]
];
const repository = createLocalRepository({ seed, persist: async value => {
    await mkdir(dirname(stateFile), { recursive: true });
    const temporary = `${stateFile}.tmp`;
    await writeFile(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, stateFile);
} });
// Preserve operation receipts and history across a local server restart.
if (initial) {
    // The repository hydrates full state through an explicit trusted snapshot.
    repository.restore(initial);
}
const gateway = createGateway(repository);
const listeners = new Map();
const monthListeners = new Map();
const port = Number(process.env.SHARED_GATEWAY_PORT || 5190);
const principals = { diary: { id: 'local-diary-staff', offices: ['demo-office'] }, documents: { id: 'local-document-staff', offices: ['demo-office'] } };
const json = (response, status, value) => { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); };
const server = http.createServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
        const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
        if (!allowedHosts.includes(request.headers.host)) return json(response, 403, { message: 'Local host only' });
        if (request.headers.origin && !allowedHosts.map(host => `http://${host}`).includes(request.headers.origin)) return json(response, 403, { message: 'Local origin only' });
        const url = new URL(request.url, `http://127.0.0.1:${port}`);
        const route = url.pathname.match(/^\/api\/(diary|documents)\/(record|command|history|events|month|month-events)$/);
        if (route) {
            if (request.headers['x-local-gateway'] !== '1') return json(response, 403, { message: 'Local request header required' });
            const [, app, operation] = route;
            const principal = principals[app];
            if (request.method === 'GET' && (operation === 'month' || operation === 'month-events')) {
                const selection = monthSelection(JSON.parse(url.searchParams.get('selection')));
                await repository.authorize(principal, { ...selection, date: `${selection.month}-01` }, 'read');
                const monthKey = JSON.stringify(selection);
                const matches = record => record.scope.officeId === selection.officeId && record.scope.childId === selection.childId && record.scope.date.startsWith(`${selection.month}-`);
                if (operation === 'month') return json(response, 200, Object.values((await repository.snapshot()).records).filter(matches));
                response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
                // Register before reading: simultaneous writes may be delivered
                // twice, but sessions ignore equal/older revisions.
                const subscriber = { response, matches };
                if (!monthListeners.has(monthKey)) monthListeners.set(monthKey, new Set());
                monthListeners.get(monthKey).add(subscriber);
                response.on('close', () => { const set = monthListeners.get(monthKey); set?.delete(subscriber); if (!set?.size) monthListeners.delete(monthKey); });
                for (const record of Object.values((await repository.snapshot()).records).filter(matches)) response.write(JSON.stringify(record) + '\n');
                response.write('\n');
                return;
            }
            if (request.method === 'GET' && operation === 'events') {
                const scope = JSON.parse(url.searchParams.get('scope'));
                const key = scopeKey(scope);
                await repository.authorize(principal, scope, 'read');
                response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
                if (!listeners.has(key)) listeners.set(key, new Set());
                const subscribers = listeners.get(key); subscribers.add(response);
                response.on('close', () => { subscribers.delete(response); if (!subscribers.size) listeners.delete(key); });
                response.write(JSON.stringify(await gateway.read(scope, principal)) + '\n');
                return;
            }
            if (request.method === 'GET' && operation === 'record') return json(response, 200, await gateway.read(JSON.parse(url.searchParams.get('scope')), principal));
            if (request.method === 'GET' && operation === 'history') {
                const scope = JSON.parse(url.searchParams.get('scope'));
                await repository.authorize(principal, scope, 'read');
                return json(response, 200, (await repository.snapshot()).history[scopeKey(scope)] || []);
            }
            if (request.method === 'POST' && operation === 'command') {
                let body = '', bytes = 0;
                for await (const chunk of request) { bytes += chunk.length; if (bytes > 500000) throw new GatewayError('invalid-command', 'Request too large'); body += chunk; }
                const command = JSON.parse(body);
                if (command.app !== app) throw new GatewayError('invalid-command', '保存元アプリが一致しません。');
                const result = await gateway.execute(command, principal);
                for (const subscriber of listeners.get(scopeKey(command.scope)) || []) subscriber.write(JSON.stringify(result) + '\n');
                for (const subscribers of monthListeners.values()) for (const subscriber of subscribers) if (result && subscriber.matches(result)) subscriber.response.write(JSON.stringify(result) + '\n');
                return json(response, 200, result);
            }
            return json(response, 405, { message: 'Unsupported method' });
        }
        if (request.method !== 'GET') return json(response, 405, { message: 'Read only' });
        const file = ({ '/': 'index.html', '/diary': 'index.html', '/diary-app': 'index.html', '/documents': 'index.html', '/documents-month': 'index.html', '/app.js': 'app.js', '/common-diary': 'common.html', '/common-documents': 'common.html', '/common.js': 'common.js', '/style.css': 'style.css' })[url.pathname];
        if (!file) return json(response, 404, { message: 'Not found' });
        response.writeHead(200, { 'Content-Type': ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' })[extname(file)], 'Cache-Control': 'no-store' });
        response.end(await readFile(join(root, 'dist', file)));
    } catch (error) {
        json(response, error.code === 'revision-conflict' ? 409 : error.code === 'permission-denied' ? 403 : 400,
            { code: error.code || 'local-error', message: error.message, details: error.details || {} });
    }
});
server.listen(port, '127.0.0.1', () => console.log(`Shared local gateway: http://127.0.0.1:${port}/diary and /documents (fictional data only)`));
