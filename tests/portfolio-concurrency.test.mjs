import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {locks} from 'node:worker_threads';

const source=await readFile(new URL('../portfolio.js',import.meta.url),'utf8');
const save=source.slice(source.indexOf('async function save('),source.indexOf('function quotes('));
function tab(storage,lockManager=locks){
  const ctx=vm.createContext({localStorage:storage,navigator:{locks:lockManager},owner:'guest',raw:null,
    state:null,storageError:'',notice:'',keyFor:id=>'portfolio:'+id,render(){},normalizePortfolio:p=>p});
  vm.runInContext(save+'\nfunction load(){raw=localStorage.getItem(keyFor(owner));state=JSON.parse(raw);}',ctx);
  return ctx;
}
function sharedStorage(){
  const values=new Map();
  return {getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v)};
}
test('two editors of the same snapshot cannot both replace it',async()=>{
  const storage=sharedStorage(),a=tab(storage),b=tab(storage);
  const result=await Promise.all([a.save({positions:['A']}),b.save({positions:['B']})]);
  assert.equal(result.filter(Boolean).length,1);
  const winner=result[0]?'A':'B',loser=result[0]?b:a;
  assert.deepEqual(JSON.parse(storage.getItem('portfolio:guest')).positions,[winner]);
  assert.match(loser.notice,/最新の内容/);
  assert.equal(await loser.save({positions:[...loser.state.positions,'retry']}),true);
  assert.deepEqual(JSON.parse(storage.getItem('portfolio:guest')).positions,[winner,'retry']);
});
test('account switch while waiting and unavailable lock both prevent writes',async()=>{
  const storage=sharedStorage(),ctx=tab(storage);
  let waiting;
  await locks.request('portfolio:guest',()=>{waiting=ctx.save({positions:['A']});ctx.owner='other';});
  assert.equal(await waiting,false);
  assert.equal(await tab(storage,null).save({positions:[]}),false);
  assert.equal(storage.getItem('portfolio:guest'),null);
  assert.equal(storage.getItem('portfolio:other'),null);
});
