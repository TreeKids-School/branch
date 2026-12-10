import test from 'node:test';
import assert from 'node:assert/strict';
import { createClinicalRuntime } from './clinicalRuntime.mjs';
import { clinicalFixture, scope, initial, reportPath, canonicalPath } from './sharedSaveTestFixture.mjs';

const rowPath='daily_reports/fictional';
const legacySeed=()=>({
    [reportPath]:{officeId:scope.officeId,results:{child:{D:'本文A'}}},
    [rowPath]:{...scope,planMonth:'2026-12',content:{futurePlan:'予定B'}},
});
const peer=(f,app='documents')=>createClinicalRuntime(f.sdk,{db:{},auth:f.auth,app,storage:f.storage});
const fields=f=>f.data.get(canonicalPath)?.fields;
const latestConflict=f=>f.conflicts.at(-1);
const countHistory=f=>f.writes.filter(path=>path.startsWith(canonicalPath+'/versions/')).length;
async function begin(f){const b=peer(f);await f.runtime.getDoc(f.ref(reportPath));await b.getDoc(f.ref(reportPath));return b;}

test('different edited fields from the same starting version preserve both values',async()=>{
    const f=clinicalFixture(),b=await begin(f);
    await f.runtime.saveShared(scope,{body:'日誌の本文'},2);
    await b.saveShared(scope,{futurePlan:'書類から追加した予定'},2);
    assert.deepEqual(fields(f),{body:'日誌の本文',futurePlan:'書類から追加した予定'});
    assert.equal(countHistory(f),2);
});

test('identical final text does not prompt or create duplicate revision/history',async()=>{
    const f=clinicalFixture(),b=await begin(f);
    await f.runtime.saveShared(scope,{body:'両方とも同じ'},2);
    const result=await b.saveShared(scope,{body:'両方とも同じ'},2);
    assert.equal(result[0].revision,3);
    assert.equal(countHistory(f),1);
});

test('same field/different text stops and retains both the committed value and second draft',async()=>{
    const f=clinicalFixture(),b=await begin(f);
    await f.runtime.saveShared(scope,{body:'日誌の本文'},2);
    await assert.rejects(b.saveShared(scope,{body:'書類の本文'},2),{code:'clinical-conflict'});
    assert.equal(fields(f).body,'日誌の本文');
    assert.equal(b.savedDrafts().at(-1).edits[0].patch.body,'書類の本文');
});

test('unknown earlier revision cannot overwrite changed text',async()=>{
    const f=clinicalFixture();await f.runtime.getDoc(f.ref(reportPath));
    await assert.rejects(f.runtime.saveShared(scope,{body:'古い画面からの本文'},1),{code:'clinical-conflict'});
    assert.deepEqual(fields(f),initial.fields);
});

for(const [app,patch,expected] of [
    ['diary',{body:'本文A2'},{body:'本文A2',futurePlan:'予定B'}],
    ['documents',{futurePlan:'予定B2'},{body:'本文A',futurePlan:'予定B2'}],
])test('first save preserves the other app’s field: '+app,async()=>{
    const f=clinicalFixture(legacySeed(),{canonical:false,app});
    const before=structuredClone([...f.data]);
    await assert.rejects(f.runtime.saveShared(scope,patch,0),{code:'clinical-initial-choice'});
    await f.runtime.resolve(latestConflict(f).id,'draft',app==='diary'?0:1);
    assert.deepEqual(fields(f),expected);
    for(const [path,value] of before)assert.deepEqual(f.data.get(path),value);
    const reader=peer(f);
    assert.equal((await reader.getDoc(f.ref(reportPath))).data().results.child.D,expected.body);
    assert.equal((await reader.getDoc(f.ref(rowPath))).data().content.futurePlan,expected.futurePlan);
});

test('legacy change during comparison reopens and keeps the draft and new source value',async()=>{
    const f=clinicalFixture(legacySeed(),{canonical:false});
    await assert.rejects(f.runtime.saveShared(scope,{body:'本文A2'},0),{code:'clinical-initial-choice'});
    f.data.set(rowPath,{...f.data.get(rowPath),content:{futurePlan:'予定B2'}});
    await assert.rejects(f.runtime.resolve(latestConflict(f).id,'draft',0),{code:'clinical-initial-choice'});
    assert.equal(fields(f),undefined);
    assert.equal(latestConflict(f).details.draft.body,'本文A2');
    await f.runtime.resolve(latestConflict(f).id,'draft',0);
    assert.deepEqual(fields(f),{body:'本文A2',futurePlan:'予定B2'});
});

test('an unedited field with competing legacy values uses its own explicit choice',async()=>{
    const seed=legacySeed();
    seed[reportPath].results.child.futurePlan='予定A';
    const f=clinicalFixture(seed,{canonical:false});
    await assert.rejects(f.runtime.saveShared(scope,{body:'本文A2'},0),{code:'clinical-initial-choice'});
    assert.equal(latestConflict(f).details.field,'futurePlan');
    const {id,details}=latestConflict(f);
    await f.runtime.resolve(id,'draft',details.candidates.findIndex(item=>item.fields.futurePlan==='予定B'));
    assert.deepEqual(fields(f),{body:'本文A2',futurePlan:'予定B'});
});

test('intentional clearing stays empty, even if a legacy copy still has text',async()=>{
    const f=clinicalFixture(legacySeed());
    await f.runtime.getDoc(f.ref(reportPath));
    await f.runtime.saveShared(scope,{futurePlan:''},2);
    const reader=peer(f);
    assert.equal((await reader.getDoc(f.ref(rowPath))).data().content.futurePlan,'');
    assert.equal(f.data.get(rowPath).content.futurePlan,'予定B');
});

test('a duplicate acknowledgement does not create new history or undo disjoint saved values',async()=>{
    const f=clinicalFixture(),b=await begin(f);
    await f.runtime.saveShared(scope,{body:'本文A2'},2);
    const run=f.sdk.runTransaction;let loseReply=true;
    f.sdk.runTransaction=async(...args)=>{
        const result=await run(...args);
        if(loseReply){loseReply=false;throw new Error('lost acknowledgement');}
        return result;
    };
    await assert.rejects(b.saveShared(scope,{futurePlan:'予定B2'},2),/lost acknowledgement/);
    const writes=f.writes.length;
    const result=await b.saveShared(scope,{futurePlan:'予定B2'},2);
    assert.deepEqual(result[0].fields,{body:'本文A2',futurePlan:'予定B2'});
    assert.equal(f.writes.length,writes);
    assert.equal(countHistory(f),2);
});

test('a later receipt revision never grants permission to overwrite an older displayed field',async()=>{
    const f=clinicalFixture(); const b=await begin(f);
    await b.saveShared(scope,{futurePlan:'他画面の新しい予定'},2);
    const [merged]=await f.runtime.saveShared(scope,{body:'保存中の本文'},2);
    await assert.rejects(f.runtime.saveShared(scope,{futurePlan:'前表示からの追加入力'},merged.revision,undefined,[],{futurePlan:initial.fields.futurePlan}),{code:'clinical-conflict'});
    assert.deepEqual(fields(f),{body:'保存中の本文',futurePlan:'他画面の新しい予定'});
    await f.runtime.resolve(latestConflict(f).id,'draft');
    assert.equal(fields(f).futurePlan,'前表示からの追加入力');
});

test('a conflict retained after a newer legacy value still preserves the original draft',async()=>{
    const f=clinicalFixture(legacySeed(),{canonical:false});
    await assert.rejects(f.runtime.saveShared(scope,{body:'本文A2'},0),{code:'clinical-initial-choice'});
    const first=latestConflict(f);
    f.data.set(rowPath,{...f.data.get(rowPath),content:{futurePlan:'方針を再変更'}});
    await assert.rejects(f.runtime.resolve(first.id,'draft',0),{code:'clinical-initial-choice'});
    assert.ok(f.runtime.savedDrafts().some(request=>request.edits[0].patch.body==='本文A2'));
    await f.runtime.resolve(latestConflict(f).id,'draft',0);
    assert.equal(fields(f).futurePlan,'方針を再変更');
});

for (const app of ['diary','documents']) for (const fault of ['none','precommit','lost-response']) test('retry draft: '+app+' / '+fault,async()=>{
 const f=clinicalFixture({},{app});
 const field=app==='diary'?'body':'futurePlan';
 const distinctScope=scope; // Different text for the same record must survive.
 await f.runtime.getDoc(f.ref(reportPath));
 const run=f.sdk.runTransaction;
 if(fault!=='none'){
   f.sdk.runTransaction=async()=>{f.sdk.runTransaction=run;throw Error('separate unavailable');};
   await assert.rejects(f.runtime.saveShared(distinctScope,{[field]:'別の未保存原稿'},2),/separate unavailable/);
   f.sdk.runTransaction=async(...args)=>{f.sdk.runTransaction=run;if(fault==='lost-response')await run(...args);throw Error(fault);};
   await assert.rejects(f.runtime.saveShared(scope,{[field]:'架空の新しい文'},2),new RegExp(fault));
 }
 await f.runtime.saveShared(scope,{[field]:'架空の新しい文'},2);
 const reopened=createClinicalRuntime(f.sdk,{db:{},auth:f.auth,app,storage:f.storage});
 const drafts=reopened.savedDrafts();
 const same=drafts.filter(x=>x.edits.some(e=>e.patch?.[field]==='架空の新しい文'));
 assert.equal(same.length,0,"acknowledged retry must not leave a recovery draft");
 const distinct=drafts.filter(x=>x.edits.some(e=>e.patch?.[field]==='別の未保存原稿'));
 assert.equal(f.data.get(canonicalPath).fields[field],'架空の新しい文');
 assert.equal(f.writes.filter(p=>p.startsWith(canonicalPath+'/versions/')).length,1);
 assert.equal(f.writes.filter(p=>p.startsWith('communicationOperations/')).length,1);
 assert.equal(distinct.length,fault==='none'?0:1);
});
