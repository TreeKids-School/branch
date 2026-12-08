import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@babel/parser';
import { mergeBackupRowsIntoReport } from './backup.js';

test('backup restoration ignores imported times while preserving previously stored times',()=>{
    const original={dailyTable:{child:{transportTime:'14:25',endTime:'17:00',assignedStaff:'A'}}};
    for(const fields of [{restore:{t:{transportTime:'10:00',endTime:'11:00',notes:'取り込む備考'}}},{transportTime:'10:00',endTime:'11:00',pickupLocation:'学校'}]){
        const {data}=mergeBackupRowsIntoReport(original,[{matchedChild:{id:'child'},...fields}]);
        assert.equal(data.dailyTable.child.transportTime,'14:25');assert.equal(data.dailyTable.child.endTime,'17:00');
        assert.equal(original.dailyTable.child.assignedStaff,'A');
    }
});

test('backup restoration cannot introduce time values into a newly registered day',()=>{
    const {data}=mergeBackupRowsIntoReport(null,[{matchedChild:{id:'child'},restore:{t:{transportTime:'10:00',endTime:'11:00',notes:'備考'}}}]);
    assert.deepEqual(data.dailyTable.child,{notes:'備考'});
});

test('the actual attendance CSV mapping ignores pickup times and retains old times',()=>{
    const source=readFileSync(new URL('../components/CSVImportModal.jsx',import.meta.url),'utf8');
    const nodes=[],queue=[parse(source,{sourceType:'module',plugins:['jsx']})];
    while(queue.length){const node=queue.pop();if(!node||typeof node!=='object')continue;nodes.push(node);for(const [key,value]of Object.entries(node)){if(['loc','extra'].includes(key))continue;if(Array.isArray(value))queue.push(...value);else if(value&&typeof value==='object')queue.push(value);}}
    const assignment=nodes.find(node=>node.type==='AssignmentExpression'&&node.left.type==='MemberExpression'&&node.left.object.name==='currentTable'&&node.right.type==='ObjectExpression');
    for(const previous of [{transportTime:'14:25',endTime:'17:00'},{}]){
        const mapped=runInNewContext('('+source.slice(assignment.right.start,assignment.right.end)+')',{currentTable:{child:previous},child:{id:'child'},row:{pickupTime:'10:00',endTime:'11:00',pickupLocation:'学校',notes:'備考'}});
        assert.equal(mapped.transportTime,previous.transportTime);assert.equal(mapped.endTime,previous.endTime);assert.equal(mapped.notes,'備考');
    }
    assert.doesNotMatch(source,/action:\s*'saveIndividualTreeComm'/);
});
