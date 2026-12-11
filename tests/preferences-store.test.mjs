import assert from 'node:assert/strict';
import test from 'node:test';
import {createPreferenceStore} from '../lib/preferences-store.js';

const env={BLOB_READ_WRITE_TOKEN:'server-only-test-token',DESCOPE_PROJECT_ID:'project'};
const defaults=()=>({version:1,board:['nikkei'],favorites:['nikkei'],futuresFavorites:[],cryptoFavorites:[],watchView:'charts',compact:false,focusId:'nikkei',updatedAt:'2026-12-09T00:00:00.000Z'});
class BlobPreconditionFailedError extends Error{}
function fixture(){
  const records=new Map(),calls=[];let next=0;
  const sdk={BlobPreconditionFailedError,
    async get(key,options){
      calls.push({method:'get',key,options});const record=records.get(key);if(!record)return null;
      const bytes=Buffer.from(record.text);
      return {statusCode:200,blob:{etag:record.revision,size:bytes.length},stream:new ReadableStream({start(controller){controller.enqueue(bytes);controller.close();}})};
    },
    async put(key,text,options){
      calls.push({method:'put',key,text,options});const previous=records.get(key);
      if(options.ifMatch&&previous?.revision!==options.ifMatch)throw new BlobPreconditionFailedError();
      if(previous&&!options.allowOverwrite)throw new Error('Already exists');
      const revision=`\"revision-${++next}\"`;records.set(key,{revision,text});return {etag:revision};
    }
  };
  const store=()=>createPreferenceStore({env,getSdk:async()=>sdk});
  return {records,calls,sdk,store};
}

test('cloud sync stays disabled until a private store token is configured',()=>{
  assert.equal(createPreferenceStore({env:{DESCOPE_PROJECT_ID:'project'},getSdk:()=>{throw Error('should not import');}}),null);
});

test('simultaneous first reads migrate exactly one value and return the winning revision',async()=>{
  const f=fixture(),pc=defaults(),mobile=defaults();pc.futuresFavorites=['xyz:NVDA'];mobile.cryptoFavorites=[1];
  const [a,b]=await Promise.all([f.store().load('user',pc),f.store().load('user',mobile)]);
  assert.deepEqual(a,b);assert.equal(f.records.size,1);assert.deepEqual(a.preferences.futuresFavorites,['xyz:NVDA']);
  const creates=f.calls.filter(c=>c.method==='put');assert.equal(creates.length,2);
  assert(creates.every(c=>c.options.allowOverwrite===false&&!Object.hasOwn(c.options,'ifMatch')));
});

test('conditional writes from separate store instances admit one winner and reject stale saves',async()=>{
  const f=fixture(),record=await f.store().load('user',defaults()),pc=defaults(),mobile=defaults();
  pc.futuresFavorites=['xyz:NVDA'];mobile.cryptoFavorites=[1];
  const [a,b]=await Promise.all([f.store().save('user',record.revision,pc),f.store().save('user',record.revision,mobile)]);
  assert.equal(a.saved,true);assert.equal(b.saved,false);
  const latest=await f.store().load('user',defaults());assert.deepEqual(latest.preferences.futuresFavorites,['xyz:NVDA']);
  assert.deepEqual(latest.preferences.cryptoFavorites,[]);assert.notEqual(latest.revision,record.revision);
});

test('all settings stay private, reads bypass cache, and paths separate owners and projects',async()=>{
  const f=fixture();await f.store().load('user@example.test',null);await f.store().load('other-user',null);
  await createPreferenceStore({env:{...env,DESCOPE_PROJECT_ID:'other-project'},getSdk:async()=>f.sdk}).load('user@example.test',null);
  assert.equal(f.records.size,3);
  for(const call of f.calls){
    assert.match(call.key,/^hwmarkets-preferences\/v1\/[a-f0-9]{64}\.json$/);assert(!call.key.includes('user'));
    assert.equal(call.options.access,'private');assert.equal(call.options.token,env.BLOB_READ_WRITE_TOKEN);
    assert(call.options.abortSignal instanceof AbortSignal);
    if(call.method==='get')assert.equal(call.options.useCache,false);
    else{assert.equal(call.options.addRandomSuffix,false);assert(!call.text.includes(env.BLOB_READ_WRITE_TOKEN));}
  }
});

test('a missing object cannot be recreated by a stale save',async()=>{
  const f=fixture();assert.deepEqual(await f.store().save('user','\"missing\"',defaults()),{saved:false});
  assert.equal(f.records.size,0);assert.equal(f.calls[0].options.ifMatch,'\"missing\"');
});

test('stored corruption and unsupported schema fail without overwriting the record',async()=>{
  for(const text of ['invalid-json',JSON.stringify({version:2,preferences:defaults()}),JSON.stringify({version:1,preferences:{}}),JSON.stringify({version:1,preferences:defaults(),extra:true})]){
    const f=fixture();await f.store().load('user',null);const [key,record]=[...f.records][0];record.text=text;const before=f.calls.filter(c=>c.method==='put').length;
    await assert.rejects(()=>f.store().load('user',defaults()));assert.equal(f.records.get(key).text,text);
    assert.equal(f.calls.filter(c=>c.method==='put').length,before);
  }
});

test('oversized responses fail before buffering or writing',async()=>{
  const f=fixture();await f.store().load('user',null);const record=[...f.records.values()][0];record.text='x'.repeat(16385);
  await assert.rejects(()=>f.store().load('user',defaults()));
  assert.equal(f.calls.filter(c=>c.method==='put').length,1);
});

test('response size is bounded even when its metadata omits the length',async()=>{
  const f=fixture();let cancelled=false;
  f.sdk.get=async()=>({statusCode:200,blob:{etag:'\"revision\"',size:0},stream:new ReadableStream({
    start(controller){controller.enqueue(Buffer.alloc(16385));},cancel(){cancelled=true;}
  })});
  await assert.rejects(()=>f.store().load('user',defaults()));assert.equal(cancelled,true);assert.equal(f.records.size,0);
});

test('network and authorization failures propagate without a replacement write',async()=>{
  const f=fixture();f.sdk.get=async()=>{throw Error('provider outage');};
  await assert.rejects(()=>f.store().load('user',defaults()),/provider outage/);assert.equal(f.records.size,0);
  f.sdk.put=async()=>{throw Error('access denied');};
  await assert.rejects(()=>f.store().save('user','\"revision\"',defaults()),/access denied/);
});

test('failed initial creation is not reported as migrated when no winner exists',async()=>{
  const f=fixture();f.sdk.put=async()=>{throw Error('creation failed');};
  await assert.rejects(()=>f.store().load('user',defaults()),/creation failed/);assert.equal(f.records.size,0);
});

test('an existing authoritative object ignores an invalid legacy seed',async()=>{
  const f=fixture(),initial=await f.store().load('user',defaults());
  const next={...defaults(),futuresFavorites:['xyz:NVDA']};
  const saved=await f.store().save('user',initial.revision,next);
  const current=await f.store().load('user',undefined);
  assert.equal(current.revision,saved.revision);assert.deepEqual(current.preferences.futuresFavorites,['xyz:NVDA']);
  assert.equal(f.calls.filter(c=>c.method==='put').length,2);
});

test('an invalid legacy seed cannot initialize a missing object',async()=>{
  const f=fixture();await assert.rejects(()=>f.store().load('user',undefined));
  assert.equal(f.records.size,0);assert.equal(f.calls.filter(c=>c.method==='put').length,0);
});

test('invalid revision and invalid preferences cannot become an unconditional write',async()=>{
  const f=fixture();
  for(const revision of ['',null,'\n','a'.repeat(201)])await assert.rejects(()=>f.store().save('user',revision,defaults()));
  await assert.rejects(()=>f.store().save('user','\"revision\"',{}));
  assert.equal(f.calls.length,0);
});
