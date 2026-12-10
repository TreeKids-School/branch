import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createRequire} from 'node:module';
import {createClinicalRuntime} from './clinicalRuntime.mjs';
import {clinicalFixture,scope,initial,reportPath,canonicalPath} from './sharedSaveTestFixture.mjs';

const {parse}=createRequire(new URL('../branch/package.json',import.meta.url))('@babel/parser');
const source=readFileSync(new URL('../branch/src/hooks/useStorage.js',import.meta.url),'utf8');
const node=parse(source,{sourceType:'module'}).program.body
    .find(item=>item.type==='VariableDeclaration'&&item.declarations[0]?.id.name==='writeResultPatch').declarations[0].init;
function writer(f,runtime=f.runtime){
    // Execute the actual diary adapter; only the SDK/database are fictional.
    return runInNewContext(`(${source.slice(node.start,node.end)})`,{clinicalRuntime:runtime,firestore:{},doc:f.sdk.doc});
}
const payload=patch=>({reportId:reportPath.split('/')[1],...scope,expectedRevision:2,
    baseD:initial.fields.body,baseFuturePlan:initial.fields.futurePlan,patch});
const current=f=>f.data.get(canonicalPath).fields;
async function editors(f){
    const second=createClinicalRuntime(f.sdk,{db:{},auth:f.auth,app:'documents',storage:f.storage,onConflict:conflict=>f.conflicts.push(conflict)});
    await f.runtime.getDoc(f.ref(reportPath));await second.getDoc(f.ref(reportPath));
    return [writer(f),writer(f,second),second];
}

for(const field of ['D','futurePlan'])test('actual diary first save preserves the other field: '+field,async()=>{
    const rowPath='daily_reports/fictional';
    const f=clinicalFixture({
        [reportPath]:{officeId:scope.officeId,results:{child:{D:'元の本文'}}},
        [rowPath]:{...scope,planMonth:'2026-12',content:{futurePlan:'元の予定'}},
    },{canonical:false});
    await f.runtime.getDoc(f.ref(reportPath));
    const save=writer(f),patch={[field]:'明示的な入力'};
    await assert.rejects(save({...payload(patch),expectedRevision:0,baseD:'元の本文',baseFuturePlan:'元の予定'}),{code:'clinical-initial-choice'});
    await f.runtime.resolve(f.conflicts.at(-1).id,'draft',0);
    assert.deepEqual(current(f),field==='D'?{body:'明示的な入力',futurePlan:'元の予定'}:{body:'元の本文',futurePlan:'明示的な入力'});
    assert.equal(f.data.get(rowPath).content.futurePlan,'元の予定');
    assert.equal(f.data.get(reportPath).results.child.D,'元の本文');
});

test('actual diary adapters retain independent body/plan edits without a conflict callback',async()=>{
    const f=clinicalFixture(),[a,b]=await editors(f);
    await a(payload({D:'日誌の本文'}));
    const acknowledgement=await b(payload({futurePlan:'別画面の予定'}));
    assert.deepEqual(current(f),{body:'日誌の本文',futurePlan:'別画面の予定'});
    assert.equal(acknowledgement.result.D,'日誌の本文');
    assert.equal(acknowledgement.result.futurePlan,'別画面の予定');
    assert.equal(f.conflicts.length,0);
});

test('actual diary same-field conflict keeps both candidates and stops accompanying status',async()=>{
    const f=clinicalFixture(),[a,b,second]=await editors(f);
    await a(payload({futurePlan:'先に保存した予定'}));
    const committedWrites=f.writes.length;
    await assert.rejects(b(payload({futurePlan:'後から書いた予定',isCompleted:true})),{code:'clinical-conflict'});
    assert.equal(current(f).futurePlan,'先に保存した予定');
    assert.equal(f.writes.length,committedWrites);
    assert.equal(f.data.get(reportPath).results.child.isCompleted,undefined);
    assert.equal(f.conflicts.at(-1).details.draft.futurePlan,'後から書いた予定');
    assert.ok(second.savedDrafts().some(request=>request.edits.some(edit=>edit.patch?.futurePlan==='後から書いた予定')));
});

for(const value of ['同じ内容',''])test('actual diary equal final text needs no conflict or duplicate history: '+JSON.stringify(value),async()=>{
    const f=clinicalFixture(),[a,b]=await editors(f);
    await a(payload({futurePlan:value}));
    const version=f.data.get(canonicalPath).revision;
    const histories=f.writes.filter(path=>path.includes('/versions/')).length;
    await b(payload({futurePlan:value}));
    assert.equal(f.conflicts.length,0);
    assert.equal(f.data.get(canonicalPath).revision,version);
    assert.equal(f.writes.filter(path=>path.includes('/versions/')).length,histories);
    assert.equal(current(f).futurePlan,value);
});
