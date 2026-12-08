import test from 'node:test';
import assert from 'node:assert/strict';
import { createClinicalRuntime } from './clinicalRuntime.mjs';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { changedResultFields, metadataOnlyReport } from '../branch/src/utils/communicationSafety.js';
const { parse } = createRequire(new URL('../branch/package.json', import.meta.url))('@babel/parser');
const realSdk = createRequire(new URL('../branch/package.json', import.meta.url))('firebase/firestore');
const { serverTimestamp } = realSdk;
const { initializeApp, deleteApp } = createRequire(new URL('../branch/package.json', import.meta.url))('firebase/app');

const scope = { officeId: 'office', childId: 'child', date: '2026-12-01' };
const key = 'office~child~2026-12-01';
const canonicalPath = `communicationRecords/${key}`;
const initial = { scope, officeId: 'office', childId: 'child', date: scope.date, month: '2026-12', revision: 2, fields: { body: '正本の本文', futurePlan: '保存済みの予定' } };
const reportPath = `reports/office_${scope.date}`;
function assertFirestoreArrayTransforms(value, inArray=false, path='data') {
    if(value?._methodName==='serverTimestamp'&&inArray)throw new Error('serverTimestamp() is not supported inside arrays: '+path);
    if(Array.isArray(value))value.forEach((item,index)=>assertFirestoreArrayTransforms(item,true,path+'['+index+']'));
    else if(value&&typeof value==='object')for(const [key,item]of Object.entries(value))assertFirestoreArrayTransforms(item,inArray,path+'.'+key);
}

test('real SDK server timestamps never occur inside receipt arrays, including atomic related state', async t => {
    const f=clinicalFixture();
    const app=initializeApp({projectId:'local-contract-validation-only'},'clinical-contract-'+crypto.randomUUID());
    t.after(()=>deleteApp(app));
    // set/update parse through the real SDK; never call commit or read from it.
    const validationDb=realSdk.getFirestore(app),validationBatch=realSdk.writeBatch(validationDb);
    assert.throws(()=>validationBatch.set(realSdk.doc(validationDb,'checks','invalid'),{records:[{at:serverTimestamp()}]}),/serverTimestamp/);
    f.sdk.serverTimestamp=serverTimestamp;
    const run=f.sdk.runTransaction;
    f.sdk.runTransaction=(db,callback)=>run(db,tx=>callback({...tx,
        set(ref,value,options){assertFirestoreArrayTransforms(value,false,ref.path);validationBatch.set(realSdk.doc(validationDb,ref.path),value,options);return tx.set(ref,value,options);},
        update(ref,value,...args){assertFirestoreArrayTransforms(value,false,ref.path);validationBatch.update(realSdk.doc(validationDb,ref.path),value,...args);return tx.update(ref,value,...args);}
    }));
    await f.runtime.getDoc(f.ref(reportPath));
    await f.runtime.saveShared(scope,{futurePlan:'SDK契約のテスト'},2,undefined,[{method:'set',ref:f.ref(reportPath),data:{results:{child:{isCompleted:true}}},options:{merge:true}}]);
    assert.equal(f.data.get(canonicalPath).fields.futurePlan,'SDK契約のテスト');
    assert.equal(f.data.get(reportPath).results.child.isCompleted,true);
    const receipt=[...f.data.entries()].find(([path])=>path.startsWith('communicationOperations/'))[1];
    assert.equal(receipt.records[0].updatedAt,undefined);
    assert.ok(receipt.at);
    assert.equal(f.writes.filter(path=>path.includes('/versions/')).length,1);
    // Lose only the acknowledgement of the next commit, then resend the same
    // intent: reading its receipt must not write another revision or history.
    const guardedRun=f.sdk.runTransaction; let loseReply=true;
    f.sdk.runTransaction=async(...args)=>{const result=await guardedRun(...args);if(loseReply){loseReply=false;throw new Error('lost acknowledgement');}return result;};
    await assert.rejects(f.runtime.saveShared(scope,{body:'応答が遅れた本文'},3),/lost acknowledgement/);
    const writeCount=f.writes.length;
    const replay=await f.runtime.saveShared(scope,{body:'応答が遅れた本文'},3);
    assert.equal(replay[0].fields.body,'応答が遅れた本文');
    assert.equal(replay[0].revision,4);assert.equal(f.writes.length,writeCount);
});
export function clinicalFixture(seed = {}, { canonical = true, app = 'diary' } = {}) {
    const data = new Map(Object.entries({ ...(canonical ? { [canonicalPath]: initial } : {}), [reportPath]: { children: [{ id: 'child', name: '架空の児童' }], results: { child: { D: '旧本文', futurePlan: '旧予定' } }, dailyTable: { child: { transportTime: '14:00', endTime: '17:00' } } }, ...seed }).map(([path, value]) => [path, structuredClone(value)]));
    const writes = [], reads = [], conflicts = [], saved = [], storageData = new Map();
    const storage = { setItem: (id, value) => storageData.set(id, value), getItem: id => storageData.get(id) || null, removeItem: id => storageData.delete(id), get length() { return storageData.size; }, key: index => [...storageData.keys()][index] };
    const ref = path => ({ path, id: path.split('/').at(-1), type: 'document', parent: { path: path.split('/').slice(0, -1).join('/'), id: path.split('/').at(-2) } });
    const snapshot = (reference, source = data) => ({ ref: reference, id: reference.id, exists: () => source.has(reference.path), data: () => structuredClone(source.get(reference.path)), metadata: { hasPendingWrites: false } });
    const getPath = (value, path) => path.split('.').reduce((current, field) => current?.[field], value);
    const setPath = (target, path, value) => { const parts = path.split('.'); let node = target; for (const name of parts.slice(0, -1)) node = node[name] ||= {}; if (value?.__delete) delete node[parts.at(-1)]; else node[parts.at(-1)] = structuredClone(value); };
    const merge = (target, patch) => { for (const [name, value] of Object.entries(patch)) { if (value && typeof value === 'object' && !Array.isArray(value) && !value.__delete) merge(target[name] ||= {}, value); else setPath(target, name, value); } return target; };
    let queue = Promise.resolve();
    const sdk = {
        doc: (parent, ...parts) => ref([parent?.path, ...parts].filter(Boolean).join('/')),
        collection: (parent, ...parts) => ({ path: [parent?.path, ...parts].filter(Boolean).join('/'), type: 'collection' }),
        where: (field, op, value) => ({ field, op, value }), query: (collection, ...constraints) => ({ ...collection, constraints }),
        serverTimestamp: () => 'server-time',
        getDocFromServer: async reference => { reads.push(reference.path); return snapshot(reference); },
        getDocsFromServer: async query => {
            reads.push(query.path);
            const docs = [...data.keys()].filter(path => path.startsWith(query.path + '/') && path.split('/').length === query.path.split('/').length + 1).filter(path => (query.constraints || []).every(c => c.op !== '==' || getPath(data.get(path), c.field) === c.value)).map(path => snapshot(ref(path)));
            return { docs, forEach: callback => docs.forEach(callback), size: docs.length, empty: !docs.length };
        },
        runTransaction(_db, callback) {
            const work = queue.then(async () => {
                const staged = new Map([...data].map(([path, value]) => [path, structuredClone(value)])), stagedWrites = [];
                let wrote = false;
                const tx = {
                    get: async reference => { assert.equal(wrote, false, 'all transaction reads must finish before writes'); reads.push(reference.path); return snapshot(reference, staged); },
                    set(reference, patch, options) { wrote = true; staged.set(reference.path, options?.merge ? merge(staged.get(reference.path) || {}, patch) : structuredClone(patch)); stagedWrites.push(reference.path); return tx; },
                    update(reference, patch, value) { wrote = true; if (!staged.has(reference.path)) throw new Error('missing document'); const next = staged.get(reference.path); if (patch?.parts) setPath(next, patch.parts.join('.'), value); else for (const [name, item] of Object.entries(patch)) setPath(next, name, item); stagedWrites.push(reference.path); return tx; },
                    delete(reference) { wrote = true; staged.delete(reference.path); stagedWrites.push(reference.path); return tx; }
                };
                const result = await callback(tx); data.clear(); for (const [path, value] of staged) data.set(path, value); writes.push(...stagedWrites); return result;
            });
            queue = work.catch(() => {}); return work;
        }
    };
    const auth = { currentUser: { uid: 'staff' } };
    const runtime = createClinicalRuntime(sdk, { db: {}, auth, app, storage, onConflict: conflict => conflicts.push(conflict), onSaved: value => saved.push(value) });
    return { runtime, sdk, data, writes, reads, conflicts, saved, storageData, storage, auth, ref };
}

test('the actual diary Firestore adapter reads the canonical body without migrating or writing legacy data', async () => {
    const f = clinicalFixture(); const snapshot = await f.runtime.getDoc(f.ref(reportPath));
    assert.equal(snapshot.data().results.child.D, '正本の本文'); assert.equal(f.data.get(reportPath).results.child.D, '旧本文'); assert.deepEqual(f.writes, []);
});

test('forensic comparison reads the legacy copy as-is while ordinary reads project the canonical body', async () => {
    const legacyPath=`children/child/app_categories/書類管理/tree_communications/office_${scope.date}`;
    const f=clinicalFixture({[legacyPath]:{officeId:'office',tree_comm_text:'旧共有先に残る本文'}});
    const source=readFileSync(new URL('../branch/src/lib/clinicalFirestore.js',import.meta.url),'utf8');
    const declaration=parse(source,{sourceType:'module'}).program.body.find(item=>item.declaration?.id?.name==='getLegacyClinicalCopyFromServer').declaration;
    const read=runInNewContext(`(${source.slice(declaration.start,declaration.end)})`,{sdk:f.sdk,auth:f.auth});
    const raw=await read(f.ref(legacyPath));
    assert.equal(raw.data().tree_comm_text,'旧共有先に残る本文');
    assert.equal((await f.runtime.getDoc(f.ref(legacyPath))).data().tree_comm_text,'正本の本文');
    await assert.rejects(read(f.ref(reportPath)),/比較以外/);
    assert.deepEqual(f.writes,[]);
});

test('a body update writes one canonical record, history and receipt, preserving the legacy copies', async () => {
    const f = clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    await f.runtime.saveShared(scope, { body: '編集した正本' }, 2);
    assert.equal(f.data.get(canonicalPath).fields.body, '編集した正本'); assert.equal(f.data.get(canonicalPath).revision, 3);
    assert.equal(f.data.get(reportPath).results.child.D, '旧本文');
    assert.equal(f.writes.filter(path => path.includes('/versions/')).length, 1); assert.equal(f.writes.filter(path => path.startsWith('communicationOperations/')).length, 1);
});

test('metadata-only changes work without resaving any body or losing other table fields', async () => {
    const f = clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    await f.runtime.commit([{ method: 'set', ref: f.ref(reportPath), data: { dailyTable: { child: { transportTime: '15:00' } } }, options: { merge: true } }]);
    assert.equal(f.data.get(reportPath).dailyTable.child.transportTime, '15:00'); assert.equal(f.data.get(reportPath).dailyTable.child.endTime, '17:00');
    assert.equal(f.data.get(canonicalPath).revision, 2); assert.equal(f.writes.some(path => path.startsWith('communicationRecords/')), false);
});

test('native lease/chat transactions keep FieldPath deletion and use their fresh transactional reads', async () => {
    const f = clinicalFixture({ [reportPath]: { activeLocks: { child: { userId: 'staff' } } } });
    await f.runtime.transact(async tx => { const snap = await tx.get(f.ref(reportPath)); assert.equal(snap.data().activeLocks.child.userId, 'staff'); tx.update(f.ref(reportPath), { parts: ['activeLocks', 'child'], _internalPath: { segments: ['activeLocks', 'child'] } }, { __delete: true }); });
    assert.equal(f.data.get(reportPath).activeLocks.child, undefined); assert.equal(f.writes.some(path => path.startsWith('communicationRecords/')), false);
});

test('initial legacy differences are shown for explicit selection, never automatically copied on read or edit', async () => {
    const f = clinicalFixture({}, { canonical: false }); await f.runtime.getDoc(f.ref(reportPath));
    assert.equal(f.writes.length, 0);
    await assert.rejects(f.runtime.saveShared(scope, { body: '下書き' }, 0), { code: 'clinical-initial-choice' });
    assert.equal(f.data.has(canonicalPath), false); assert.equal(f.writes.length, 0); assert.ok(f.conflicts[0].details.candidates.length);
});

test('a missing task index cannot cancel or recreate existing staff tasks during a future-plan save', async () => {
    const taskPath = `staff/assignee/tasks/document_future_plan_office_child_${scope.date}`;
    const f = clinicalFixture({ 'offices/office/monthly_staff_assignments/2026-12': { assignments: { child: 'assignee' } }, [taskPath]: { status: 'pending', title: '元の担当タスク' } });
    await f.runtime.getDoc(f.ref(reportPath)); await f.runtime.saveShared(scope, { futurePlan: '予定だけ編集' }, 2);
    assert.deepEqual(f.data.get(taskPath), { status: 'pending', title: '元の担当タスク' });
});

function diaryWriter(f) {
    const source = readFileSync(new URL('../branch/src/hooks/useStorage.js', import.meta.url), 'utf8');
    const ast = parse(source, { sourceType: 'module' });
    const declaration = ast.program.body.find(item => item.type === 'VariableDeclaration' && item.declarations[0]?.id.name === 'writeResultPatch').declarations[0].init;
    return runInNewContext(`(${source.slice(declaration.start, declaration.end)})`, {
        clinicalRuntime: f.runtime, firestore: {}, doc: f.sdk.doc,
        setDoc: (ref, data, options) => f.runtime.commit([{ method: 'set', ref, data: JSON.parse(JSON.stringify(data)), options }])
    });
}

function diaryStorage(f) {
    const source = readFileSync(new URL('../branch/src/hooks/useStorage.js', import.meta.url), 'utf8');
    const ast = parse(source, { sourceType: 'module' });
    const declaration = ast.program.body.find(item => item.type === 'ExportNamedDeclaration' && item.declaration?.declarations?.[0]?.id.name === 'callStorage').declaration.declarations[0].init;
    return runInNewContext(`(${source.slice(declaration.start, declaration.end)})`, {
        // vm creates another JS realm; production bundles both modules in one.
        clinicalRuntime:{...f.runtime,commit:(operations,...args)=>f.runtime.commit(operations.map(edit=>({...edit,data:JSON.parse(JSON.stringify(edit.data))})),...args)}, firestore:{app:{options:{projectId:'fictional-only'}}}, auth:f.auth, doc:f.sdk.doc,
        isLocal:()=>false, console:{error(){},warn(){}}, changedResultFields, metadataOnlyReport,
        writeResultPatch:diaryWriter(f), getDoc:ref=>f.runtime.getDoc(ref),
        setDoc:(ref,data,options)=>f.runtime.commit([{method:'set',ref,data:JSON.parse(JSON.stringify(data)),options}]),
        runTransaction:(_db,callback)=>f.runtime.transact(callback)
    });
}

test('the retired individual mirror action cannot write or raise a false metadata conflict',async()=>{
    const f=clinicalFixture();
    await assert.rejects(diaryStorage(f)({action:'saveIndividualTreeComm',childId:'child',date:scope.date,data:{name:'架空児童',transportTime:'14:25'}}),{code:'clinical-legacy-write'});
    assert.equal(f.writes.length,0);assert.equal(f.conflicts.length,0);
});

test('an attendance import containing unchanged canonical text never rewrites a body', async () => {
    const f=clinicalFixture(), base=(await f.runtime.getDoc(f.ref(reportPath))).data();
    await diaryStorage(f)({action:'saveReport',officeId:scope.officeId,date:scope.date,baseReport:base,
        data:{...base,dailyTable:{child:{...base.dailyTable.child,transportTime:'15:00'}}}});
    assert.equal(f.data.get(canonicalPath).revision,2);
    assert.equal(f.writes.some(path=>path.startsWith('communicationRecords/')),false);
    assert.equal(f.data.get(reportPath).dailyTable.child.transportTime,'15:00');
});

test('a backup import cannot commit a body if the same import has a chat conflict', async () => {
    const f=clinicalFixture(), base=(await f.runtime.getDoc(f.ref(reportPath))).data();
    f.data.get(reportPath).messages={child:[{id:'remote',text:'他画面の新しいメモ'}]};
    await assert.rejects(diaryStorage(f)({action:'saveReport',officeId:scope.officeId,date:scope.date,baseReport:base,
        data:{results:{child:{...base.results.child,D:'復元する本文'}},messages:{child:[{id:'backup',text:'復元メモ'}]}}}));
    assert.equal(f.data.get(canonicalPath).fields.body,'正本の本文');
    assert.equal(f.writes.length,0);
});

test('a selected backup row saves canonical text, chat and time without changing another child or day', async () => {
    const peerPath='communicationRecords/office~peer~2026-12-01', otherPath='communicationRecords/office~child~2026-12-02';
    const peer={...initial,scope:{...scope,childId:'peer'},childId:'peer',fields:{body:'他児童の本文',futurePlan:''}};
    const other={...initial,scope:{...scope,date:'2026-12-02'},date:'2026-12-02',fields:{body:'翌日の本文',futurePlan:''}};
    const f=clinicalFixture({[peerPath]:peer,[otherPath]:other}), base=(await f.runtime.getDoc(f.ref(reportPath))).data();
    await diaryStorage(f)({action:'saveReport',officeId:scope.officeId,date:scope.date,baseReport:base,
        data:{results:{child:{...base.results.child,D:'復元本文'}},messages:{child:[{id:'restore',text:'復元メモ'}]},dailyTable:{child:{transportTime:'15:00'}}}});
    assert.equal(f.data.get(canonicalPath).fields.body,'復元本文');
    assert.equal(f.data.get(reportPath).messages.child[0].text,'復元メモ');
    assert.equal(f.data.get(reportPath).dailyTable.child.transportTime,'15:00');
    assert.equal(f.data.get(reportPath).dailyTable.child.endTime,'17:00');
    assert.equal(f.data.get(reportPath).results.child.__revision,undefined);
    assert.equal(f.data.get(reportPath).results.child.D,'旧本文');
    assert.deepEqual(f.data.get(peerPath),peer); assert.deepEqual(f.data.get(otherPath),other);
});

test('an explicit import revision can restore earlier text after a fresh report read without relabelling an old editor base', async () => {
    const f=clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    const newer={...initial,revision:3,fields:{...initial.fields,body:'別画面が変更した第3版'}};
    f.data.set(canonicalPath,newer); f.runtime.ingest([newer]);
    const base=(await f.runtime.getDoc(f.ref(reportPath))).data();
    await diaryStorage(f)({action:'saveReport',officeId:scope.officeId,date:scope.date,baseReport:base,
        data:{results:{child:{...base.results.child,D:'正本の本文'}}}});
    assert.equal(f.data.get(canonicalPath).fields.body,'正本の本文');
    assert.equal(f.data.get(canonicalPath).revision,4);
});

for (const [path,field] of [['content.futurePlan','futurePlan'],['content.externalInfo','body'],['externalInfo','body']]) {
    test(`daily_reports explicitly restores ${path} even when it equals an older editor base`, async () => {
        const rowPath='daily_reports/row',row={...scope,planMonth:'2026-12',_clinicalRevision:1,content:{externalInfo:'旧書類本文',futurePlan:'旧書類予定'},title:'残す項目'};
        const f=clinicalFixture({[rowPath]:row,'children/child':{name:'架空児童'}});
        await f.runtime.getDoc(f.ref(rowPath));
        const newer={...initial,revision:3,fields:{...initial.fields,[field]:'第3版の内容'}};
        f.data.set(canonicalPath,newer);f.runtime.ingest([newer]);
        await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{[path]:initial.fields[field]}}],undefined,new Map([[key,3]]));
        assert.equal(f.data.get(canonicalPath).fields[field],initial.fields[field]);
        assert.equal(f.data.get(canonicalPath).revision,4);
        const other=field==='body'?'futurePlan':'body';
        assert.equal(f.data.get(canonicalPath).fields[other],initial.fields[other]);
        assert.deepEqual(f.data.get(rowPath).content,row.content,'the row never receives a second shared text copy');
        assert.equal(f.data.get(rowPath).title,'残す項目');
        const history=[...f.data.entries()].find(([name])=>name.startsWith(canonicalPath+'/versions/'))[1];
        assert.deepEqual(history.changed,[field]);assert.equal(history.before[field],'第3版の内容');
    });
}

test('daily_reports explicit restoration stops atomically if its preview revision has become stale', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,planMonth:'2026-12',_clinicalRevision:1,content:{futurePlan:'旧コピー'},title:'元の項目'}});
    await f.runtime.getDoc(f.ref(rowPath));
    const newer={...initial,revision:4,fields:{...initial.fields,futurePlan:'プレビュー後の変更'}};
    f.data.set(canonicalPath,newer);f.runtime.ingest([newer]);
    const before=structuredClone([...f.data]);
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{'content.futurePlan':initial.fields.futurePlan,title:'復元の付随変更'}}],undefined,new Map([[key,3]])),{code:'clinical-conflict'});
    assert.deepEqual([...f.data],before);assert.equal(f.writes.length,0);
    assert.equal(f.runtime.savedDrafts()[0].edits[0].patch.futurePlan,initial.fields.futurePlan);
});

test('daily_reports without an explicit revision still omits unchanged old shared text', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,planMonth:'2026-12',content:{futurePlan:'旧コピー'}}});
    await f.runtime.getDoc(f.ref(rowPath));
    f.data.set(canonicalPath,{...initial,revision:3,fields:{...initial.fields,futurePlan:'別画面の予定'}});
    await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{'content.futurePlan':initial.fields.futurePlan}}]);
    assert.equal(f.data.get(canonicalPath).fields.futurePlan,'別画面の予定');assert.equal(f.writes.length,0);
});

test('daily_reports date changes never copy shared text even with an explicit destination revision', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,planMonth:'2026-12',content:{futurePlan:'旧コピー'}},'children/child':{name:'架空児童'}});
    await f.runtime.getDoc(f.ref(rowPath));
    const nextKey='office~child~2026-12-02';
    await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{date:'2026-12-02','content.futurePlan':initial.fields.futurePlan}}],undefined,new Map([[nextKey,0]]));
    assert.equal(f.data.get(rowPath).date,'2026-12-02');
    assert.deepEqual(f.data.get(rowPath)._sharedScope,scope);
    assert.equal(f.data.has('communicationRecords/'+nextKey),false);
    assert.deepEqual(f.data.get(canonicalPath),initial);
});

test('clean document handles let a reopened row save without rebasing another editor draft', async () => {
    const rowPath='daily_reports/row',row={...scope,planMonth:'2026-12',_clinicalRevision:1,title:'第1版',content:{result:'初期結果'}};
    const f=clinicalFixture({[rowPath]:row});
    const first=await f.runtime.getDoc(f.ref(rowPath));
    const oldBase=f.runtime.acceptCleanDocument(first,scope);
    f.data.set(rowPath,{...row,_clinicalRevision:2,title:'他画面が第2版へ変更'});
    const fresh=await f.runtime.getDoc(f.ref(rowPath));
    const newBase=f.runtime.acceptCleanDocument(fresh,scope);
    assert.equal(newBase.revision,2);
    assert.equal(f.writes.length,0,'accepting a clean read never writes or migrates');
    await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{'content.result':'新しい画面から編集'},documentBase:newBase}]);
    assert.equal(f.data.get(rowPath)._clinicalRevision,3);
    assert.equal(f.data.get(rowPath).title,'他画面が第2版へ変更');
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'古い画面の下書き'},documentBase:oldBase}]),{code:'clinical-row-conflict'});
    assert.equal(f.data.get(rowPath).title,'他画面が第2版へ変更');
    assert.equal(f.data.get(canonicalPath).revision,2);
});

test('merely reading or accepting a clean row never changes the implicit metadata or shared baseline', async () => {
    const rowPath='daily_reports/row',row={...scope,planMonth:'2026-12',_clinicalRevision:1,title:'初期'};
    const f=clinicalFixture({[rowPath]:row});await f.runtime.getDoc(f.ref(rowPath));
    f.data.set(rowPath,{...row,_clinicalRevision:2,title:'別画面'});
    f.runtime.ingest([{...initial,revision:3,fields:{...initial.fields,body:'別画面の新しい正本'}}]);
    const fresh=await f.runtime.getDoc(f.ref(rowPath));
    f.runtime.acceptCleanDocument(fresh,scope);
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'旧セッション'}}]),{code:'clinical-row-conflict'});
    assert.equal(f.runtime.baseRevision(scope),2);assert.equal(f.writes.length,0);
});

test('clean document handles reject wrong scope, foreign snapshots and pending/cache reads', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1}});
    const snap=await f.runtime.getDoc(f.ref(rowPath));
    for(const wrong of [{...scope,childId:'peer'},{...scope,officeId:'other'},{...scope,date:'2026-12-02'}])assert.throws(()=>f.runtime.acceptCleanDocument(snap,wrong),{code:'clinical-scope'});
    assert.throws(()=>f.runtime.acceptCleanDocument({ref:f.ref(rowPath),data:()=>({...scope,_clinicalRevision:2})},scope),{code:'clinical-base'});
    const other=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1}});
    const foreign=await other.runtime.getDoc(other.ref(rowPath));
    assert.throws(()=>f.runtime.acceptCleanDocument(foreign,scope),{code:'clinical-base'});
    const otherDatabase=await f.runtime.getDoc({...f.ref(rowPath),firestore:{projectId:'another-project'}});
    assert.throws(()=>f.runtime.acceptCleanDocument(otherDatabase,scope),{code:'clinical-scope'});
    const get=f.sdk.getDocFromServer;
    for(const metadata of [{hasPendingWrites:true},{fromCache:true}]){
        f.sdk.getDocFromServer=async ref=>({...await get(ref),metadata});
        const unconfirmed=await f.runtime.getDoc(f.ref(rowPath));
        assert.throws(()=>f.runtime.acceptCleanDocument(unconfirmed,scope),{code:'clinical-base'});
    }
    assert.equal(f.writes.length,0);
});

test('clean document handles are bound to account, office and document path', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1}});
    const snap=await f.runtime.getDoc(f.ref(rowPath)),handle=f.runtime.acceptCleanDocument(snap,scope);
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref('daily_reports/other'),data:{title:'変更'},documentBase:handle}]),{code:'clinical-scope'});
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'変更'},documentBase:{...handle}}]),{code:'clinical-base'});
    f.runtime.setOffice('other');
    assert.throws(()=>f.runtime.acceptCleanDocument(snap,scope),{code:'clinical-scope'});
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'変更'},documentBase:handle}]),{code:'clinical-scope'});
    f.runtime.setOffice('');f.auth.currentUser={uid:'another-staff'};
    assert.throws(()=>f.runtime.acceptCleanDocument(snap,scope),{code:'clinical-auth'});
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'変更'},documentBase:handle}]),{code:'clinical-auth'});
    assert.equal(f.writes.length,0);
});

test('a confirmed save advances only its own document handle for sequential autosaves', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1,title:'初期'}});
    const snapshot=await f.runtime.getDoc(f.ref(rowPath)),first=f.runtime.acceptCleanDocument(snapshot,scope);
    const anotherEditor=f.runtime.acceptCleanDocument(snapshot,scope);
    const response=await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'送信した文章'},documentBase:first}]);
    const next=f.runtime.advanceDocumentBase(first,response);
    assert.equal(next.revision,2);assert.equal(first.revision,1);
    assert.throws(()=>f.runtime.advanceDocumentBase(anotherEditor,response),{code:'clinical-base'});
    assert.throws(()=>f.runtime.advanceDocumentBase(first,[...response]),{code:'clinical-base'});
    await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'保存中に追記した文章'},documentBase:next}]);
    assert.equal(f.data.get(rowPath)._clinicalRevision,3);
    assert.equal(f.data.get(rowPath).title,'保存中に追記した文章');
});

test('a delayed document save acknowledgement never adopts a newer remote document as its editing base', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1,title:'初期'}});
    const first=f.runtime.acceptCleanDocument(await f.runtime.getDoc(f.ref(rowPath)),scope);
    const run=f.sdk.runTransaction;let release,committed;
    const didCommit=new Promise(resolve=>{committed=resolve;});
    f.sdk.runTransaction=async(...args)=>{const result=await run(...args);committed();await new Promise(resolve=>{release=resolve;});return result;};
    const pending=f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'自分の第2版'},documentBase:first}]);
    await didCommit;
    f.data.set(rowPath,{...f.data.get(rowPath),_clinicalRevision:3,title:'他画面の第3版'});
    await f.runtime.getDoc(f.ref(rowPath));
    release();const response=await pending;
    f.sdk.runTransaction=run;
    const next=f.runtime.advanceDocumentBase(first,response);
    assert.equal(next.revision,2);
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'追加入力'},documentBase:next}]),{code:'clinical-row-conflict'});
    assert.equal(f.data.get(rowPath).title,'他画面の第3版');
});

test('no-op document saves keep the original version and advancement does not issue a read or write', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1,title:'初期'}});
    const base=f.runtime.acceptCleanDocument(await f.runtime.getDoc(f.ref(rowPath)),scope);
    const response=await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'初期'},documentBase:base}]);
    const reads=f.reads.length,writes=f.writes.length;
    const next=f.runtime.advanceDocumentBase(base,response);
    assert.equal(next.revision,1);assert.equal(f.reads.length,reads);assert.equal(f.writes.length,writes);
    f.auth.currentUser={uid:'other'};
    assert.throws(()=>f.runtime.advanceDocumentBase(base,response),{code:'clinical-auth'});
});

test('a lost document save reply is retried idempotently before advancing the same editor', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1,title:'初期'}});
    const base=f.runtime.acceptCleanDocument(await f.runtime.getDoc(f.ref(rowPath)),scope);
    const operation={method:'update',ref:f.ref(rowPath),data:{title:'確定した入力'},documentBase:base};
    const run=f.sdk.runTransaction;let loseReply=true;
    f.sdk.runTransaction=async(...args)=>{const response=await run(...args);if(loseReply){loseReply=false;throw new Error('reply lost');}return response;};
    await assert.rejects(f.runtime.commit([operation]),/reply lost/);
    const writes=f.writes.length,response=await f.runtime.commit([operation]);
    const next=f.runtime.advanceDocumentBase(base,response);
    assert.equal(next.revision,2);assert.equal(f.writes.length,writes);
    const nextResult=await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'続けた入力'},documentBase:next}]);
    const third=f.runtime.advanceDocumentBase(next,nextResult);
    assert.equal(third.revision,3);
    assert.throws(()=>f.runtime.advanceDocumentBase(third,response),{code:'clinical-base'});
});

test('advancing a document after a combined save does not accept an unrelated newer shared revision', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1,content:{externalInfo:'旧本文',result:'初期結果'}}});
    const base=f.runtime.acceptCleanDocument(await f.runtime.getDoc(f.ref(rowPath)),scope);
    const result=await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{'content.externalInfo':'自分の第3版','content.result':'自分の結果'},documentBase:base}],undefined,new Map([[key,2]]));
    const next=f.runtime.advanceDocumentBase(base,result);
    assert.equal(next.revision,2);assert.equal(result[0].revision,3);
    const newer={...f.data.get(canonicalPath),revision:4,fields:{...initial.fields,body:'他者の第4版'}};
    f.data.set(canonicalPath,newer);f.runtime.ingest([newer]);
    const before=structuredClone([...f.data]);
    await assert.rejects(f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{'content.externalInfo':'追加入力','content.result':'追加の結果'},documentBase:next}],undefined,new Map([[key,3]])),{code:'clinical-conflict'});
    assert.deepEqual([...f.data],before);
});

test('date-move acknowledgements advance only to an explicitly matching destination without copying the old shared text', async () => {
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1,title:'初期'},'children/child':{name:'架空児童'}});
    const base=f.runtime.acceptCleanDocument(await f.runtime.getDoc(f.ref(rowPath)),scope);
    const destination={...scope,date:'2026-12-02'};
    const result=await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{date:destination.date},documentBase:base}]);
    assert.throws(()=>f.runtime.advanceDocumentBase(base,result),{code:'clinical-scope'});
    assert.throws(()=>f.runtime.advanceDocumentBase(base,result,{...destination,childId:'other'}),{code:'clinical-scope'});
    const next=f.runtime.advanceDocumentBase(base,result,destination);
    await f.runtime.commit([{method:'update',ref:f.ref(rowPath),data:{title:'移動後の追加入力'},documentBase:next}]);
    assert.equal(next.scope.date,destination.date);assert.equal(f.data.get(rowPath)._clinicalRevision,3);
    assert.equal(f.data.has('communicationRecords/office~child~2026-12-02'),false);
    assert.deepEqual(f.data.get(canonicalPath),initial);
});

for(const readMissingFirst of [false,true])test(`a newly created document yields its exact committed base (missing read first: ${readMissingFirst})`,async()=>{
    const rowPath='daily_reports/new',f=clinicalFixture({'children/child':{name:'架空児童'}}),ref=f.ref(rowPath);
    if(readMissingFirst)await f.runtime.getDoc(ref);
    const result=await f.runtime.commit([{method:'set',ref,data:{...scope,planMonth:'2026-12',content:{result:'新規の入力'}}}]);
    const base=f.runtime.acceptCreatedDocument(result,ref,scope);
    assert.equal(base.revision,1);
    await f.runtime.commit([{method:'update',ref,data:{'content.result':'新規作成中の追加入力'},documentBase:base}]);
    assert.equal(f.data.get(rowPath)._clinicalRevision,2);
    assert.equal(f.data.get(rowPath).content.result,'新規作成中の追加入力');
    assert.throws(()=>f.runtime.acceptCreatedDocument([...result],ref,scope),{code:'clinical-base'});
    assert.throws(()=>f.runtime.acceptCreatedDocument(result,ref,{...scope,date:'2026-12-02'}),{code:'clinical-scope'});
    f.auth.currentUser={uid:'other'};
    assert.throws(()=>f.runtime.acceptCreatedDocument(result,ref,scope),{code:'clinical-auth'});
});

test('existing-document saves cannot issue new-document handles',async()=>{
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1,title:'初期'}}),ref=f.ref(rowPath);
    const base=f.runtime.acceptCleanDocument(await f.runtime.getDoc(ref),scope);
    const result=await f.runtime.commit([{method:'update',ref,data:{title:'変更'},documentBase:base}]);
    assert.throws(()=>f.runtime.acceptCreatedDocument(result,ref,scope),{code:'clinical-base'});
});

test('a delayed creation reply issues only the created version, never an intervening remote update',async()=>{
    const rowPath='daily_reports/new',f=clinicalFixture({'children/child':{name:'架空児童'}}),ref=f.ref(rowPath);
    const run=f.sdk.runTransaction;let release,committed;
    const didCommit=new Promise(resolve=>{committed=resolve;});
    f.sdk.runTransaction=async(...args)=>{const result=await run(...args);committed();await new Promise(resolve=>{release=resolve;});return result;};
    const pending=f.runtime.commit([{method:'set',ref,data:{...scope,title:'自分の新規入力'}}]);
    await didCommit;
    f.data.set(rowPath,{...f.data.get(rowPath),_clinicalRevision:2,title:'作成後の他者更新'});
    await f.runtime.getDoc(ref);release();const result=await pending;f.sdk.runTransaction=run;
    const base=f.runtime.acceptCreatedDocument(result,ref,scope);
    assert.equal(base.revision,1);
    await assert.rejects(f.runtime.commit([{method:'update',ref,data:{title:'保存中の追加入力'},documentBase:base}]),{code:'clinical-row-conflict'});
    assert.equal(f.data.get(rowPath).title,'作成後の他者更新');
});

test('saveShared related operations can advance their own document handle after an atomic resolution',async()=>{
    const rowPath='daily_reports/row',f=clinicalFixture({[rowPath]:{...scope,_clinicalRevision:1,content:{result:'維持する結果'},futurePlanResolution:'未確認'},'children/child':{name:'架空児童'}}),ref=f.ref(rowPath);
    const base=f.runtime.acceptCleanDocument(await f.runtime.getDoc(ref),scope);
    const result=await f.runtime.saveShared(scope,{futurePlan:'明示統一した予定'},2,undefined,[{method:'update',ref,data:{futurePlanResolution:'確認済み'},documentBase:base}]);
    const next=f.runtime.advanceDocumentBase(base,result);
    assert.equal(next.revision,2);assert.equal(result[0].revision,3);
    const second=await f.runtime.saveShared(scope,{futurePlan:'追加入力した予定'},3,undefined,[{method:'update',ref,data:{futurePlanResolution:'追記確認済み'},documentBase:next}]);
    assert.equal(f.runtime.advanceDocumentBase(next,second).revision,3);
    assert.equal(f.data.get(canonicalPath).fields.futurePlan,'追加入力した予定');
    assert.equal(f.data.get(rowPath).futurePlanResolution,'追記確認済み');
    assert.equal(f.data.get(rowPath).content.result,'維持する結果');
});

test('a body and diary status either commit together or leave both unchanged', async () => {
    const f = clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    f.data.get(reportPath).results.child.staffName = '別の担当';
    const write = diaryWriter(f);
    await assert.rejects(write({ ...scope, reportId: `office_${scope.date}`, patch: { D: '保存予定の本文', staffName: '自分' }, expectedRevision: 2 }), { code: 'clinical-metadata-conflict' });
    assert.equal(f.data.get(canonicalPath).fields.body, '正本の本文');
    assert.equal(f.data.get(reportPath).results.child.staffName, '別の担当'); assert.equal(f.writes.length, 0);
});

test('the actual diary writer commits body and status together and preserves unrelated fields', async () => {
    const f = clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    let transactions = 0; const run = f.sdk.runTransaction;
    f.sdk.runTransaction = (...args) => { transactions++; return run(...args); };
    await diaryWriter(f)({ ...scope, reportId: `office_${scope.date}`, patch: { D: '確定する本文', staffName: '担当A' }, expectedRevision: 2 });
    assert.equal(transactions, 1);
    assert.equal(f.data.get(canonicalPath).fields.body, '確定する本文');
    assert.equal(f.data.get(reportPath).results.child.staffName, '担当A');
    assert.equal(f.data.get(reportPath).results.child.D, '旧本文');
    assert.equal(f.data.get(canonicalPath).fields.futurePlan, '保存済みの予定');
    assert.equal(f.runtime.pending().length, 0);
});

test('a stale body prevents the accompanying diary status from being written', async () => {
    const f = clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    f.data.set(canonicalPath, { ...initial, revision: 3, fields: { ...initial.fields, body: '別画面の最新版' } });
    await assert.rejects(diaryWriter(f)({ ...scope, reportId: `office_${scope.date}`, patch: { D: '古い画面の下書き', staffName: '担当A' }, expectedRevision: 2 }), { code: 'clinical-conflict' });
    assert.equal(f.data.get(reportPath).results.child.staffName, undefined);
    assert.equal(f.data.get(canonicalPath).fields.body, '別画面の最新版');
    assert.deepEqual(f.writes, []);
    assert.equal(f.runtime.savedDrafts().length, 1);
});

test('explicit resolution retries the whole atomic edit with the selected metadata baseline', async () => {
    const f = clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    f.data.get(reportPath).results.child.staffName = '他の担当';
    await assert.rejects(diaryWriter(f)({ ...scope, reportId: `office_${scope.date}`, patch: { D: '保持した下書き', staffName: '自分' }, expectedRevision: 2 }), { code: 'clinical-metadata-conflict' });
    assert.equal(f.conflicts[0].details.scope.date, scope.date);
    await f.runtime.resolve(f.conflicts[0].id, 'draft');
    assert.equal(f.data.get(canonicalPath).fields.body, '保持した下書き');
    assert.equal(f.data.get(reportPath).results.child.staffName, '自分');
    assert.equal(f.runtime.savedDrafts().length, 1, 'the original candidate remains available');
});

test('a late save acknowledgement cannot downgrade a newer notification', async () => {
    const f = clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    const run = f.sdk.runTransaction; let acknowledge, committed;
    const didCommit = new Promise(resolve => { committed = resolve; });
    f.sdk.runTransaction = async (...args) => { const value = await run(...args); committed(); await new Promise(resolve => { acknowledge = resolve; }); return value; };
    const pending = f.runtime.saveShared(scope, { body: '自分の第3版' }, 2); await didCommit;
    const newer = { ...f.data.get(canonicalPath), revision: 4, fields: { body: '他画面の第4版', futurePlan: '新しい予定' } };
    f.data.set(canonicalPath, newer); f.runtime.ingest([newer]); acknowledge(); await pending;
    assert.equal(f.runtime.record(scope).fields.body, '他画面の第4版');
    assert.equal(f.runtime.baseRevision(scope), 3, 'an acknowledgement advances only the editing version it actually saved');
});

test('the actual diary acknowledgement cannot label an older draft with a newer notification revision', async () => {
    const f = clinicalFixture(); await f.runtime.getDoc(f.ref(reportPath));
    const run = f.sdk.runTransaction; let acknowledge, committed;
    const didCommit = new Promise(resolve => { committed = resolve; });
    f.sdk.runTransaction = async (...args) => { const value = await run(...args); committed(); await new Promise(resolve => { acknowledge = resolve; }); return value; };
    const pending = diaryWriter(f)({ ...scope, reportId: `office_${scope.date}`, patch: { D: '自分の第3版' }, expectedRevision: 2 });
    await didCommit;
    const newer = { ...f.data.get(canonicalPath), revision: 4, fields: { body: '他画面の第4版', futurePlan: '新しい予定' } };
    f.data.set(canonicalPath, newer); f.runtime.ingest([newer]); acknowledge();
    const response = await pending;
    assert.equal(response.result.D, '自分の第3版');
    assert.equal(response.result.__revision, 3);
    assert.equal(f.runtime.record(scope).revision, 4);
});
