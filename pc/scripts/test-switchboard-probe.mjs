import test from 'node:test';
import assert from 'node:assert/strict';
import { prove } from './switchboard-probe.mjs';

const ids = [7,8,9].map(n => 'S-1-5-87-1-2-3-4-' + n);
const allowed = (i,code='EACCES') => (file,flags) => {
  if (file.endsWith('reader-' + i + '.marker') && flags === 'r') return;
  throw Object.assign(new Error(),{code});
};
test('all 3 readers must see only their own marker and cannot write any marker', () => {
  for (let i=0;i<3;i++) {
    let reads=0;
    const run=(fn,groups=[ids[i]])=>prove(String(i),ids.join(','),'S-1-5-19',groups,fn);
    assert.equal(run((file,flags)=>{reads++;allowed(i)(file,flags)}),true);
    assert.equal(reads,6);
    assert.equal(run(allowed(i,'EPERM')),true);
    assert.throws(()=>run(allowed(i,'EIO')));
    for (const bad of [()=>{},allowed((i+1)%3),()=>{throw Object.assign(new Error(),{code:'ENOENT'})}]) {
      assert.throws(()=>run(bad));
    }
    assert.throws(()=>run(allowed(i),ids));
    assert.throws(()=>run(allowed(i),[]));
    assert.throws(()=>prove(String(i),ids.join(','),'S-1-5-18',[ids[i]],allowed(i)));
  }
});
