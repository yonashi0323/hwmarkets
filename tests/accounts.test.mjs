import assert from 'node:assert/strict';
import test from 'node:test';
import {createAccountHandler} from '../lib/accounts.js';

const owner='test-user';
const origin='https://orbit-markets-jp.vercel.app';
const preferences=()=>({version:1,board:['nikkei'],favorites:['nikkei'],futuresFavorites:[],cryptoFavorites:[],watchView:'charts',compact:false,focusId:'nikkei',updatedAt:'2026-12-09T00:00:00.000Z'});

function setup({legacy=null,storeEnabled=true}={}){
  let record=null,sequence=0,legacyWrites=0,loads=0;
  const saves=[];
  const user={userId:owner,email:'test@example.test',verifiedEmail:true,customAttributes:{hwmarketsPreferences:legacy===null?null:typeof legacy==='string'?legacy:JSON.stringify(legacy)}};
  const sdk={
    validateSession:async jwt=>({jwt,token:{sub:owner}}),
    me:async()=>({ok:true,data:user}),
    refresh:async()=>({ok:true,data:{sessionJwt:'new-session',refreshJwt:'new-refresh'}}),
    magicLink:{verify:async()=>({ok:true,data:{sessionJwt:'session',refreshJwt:'refresh',user}})},
    management:{user:{updateCustomAttribute:async()=>{legacyWrites++;throw Error('Descope writes must not be used');}}}
  };
  const store={
    async load(id,seed){
      assert.equal(id,owner);loads++;
      // Simulate atomic insert-if-absent; legacy seed cannot replace a record.
      if(!record){
        if(seed===undefined)throw Error('Invalid legacy seed');
        record={revision:'r'+sequence,preferences:structuredClone(seed)};
      }
      return structuredClone(record);
    },
    async save(id,expectedRevision,next){
      assert.equal(id,owner);saves.push({expectedRevision,preferences:structuredClone(next)});
      if(!record)throw Error('missing record');
      // No await between compare and commit, matching the store's atomic CAS.
      if(expectedRevision!==record.revision)return {saved:false,...structuredClone(record)};
      record={revision:'r'+ ++sequence,preferences:structuredClone(next)};
      return {saved:true,...structuredClone(record)};
    }
  };
  const makeHandler=()=>createAccountHandler({env:{NODE_ENV:'production',DESCOPE_PROJECT_ID:'project',DESCOPE_MANAGEMENT_KEY:'legacy-key'},getClient:async()=>sdk,preferenceStore:storeEnabled?store:null,now:()=>Date.parse('2026-12-09T01:00:00.000Z')});
  return {sdk,store,user,makeHandler,saves,get loads(){return loads;},get record(){return structuredClone(record);},get legacyWrites(){return legacyWrites;}};
}

async function call(handler,input,{authenticated=true}={}){
  const headers={'content-type':'application/json',origin,...(authenticated?{cookie:'__Host-hw-session=session; __Host-hw-refresh=refresh'}:{})};
  const request={method:input?'POST':'GET',headers,...(input?{body:input}:{})};
  let result;
  const response={statusCode:0,headers:{},setHeader(name,value){this.headers[name.toLowerCase()]=value;},end(text){result={status:this.statusCode,body:JSON.parse(text),headers:this.headers};}};
  await handler(request,response);return result;
}
const save=(next,baseRevision='r0')=>({action:'save',owner,baseRevision,preferences:next});

test('profile imports valid legacy preferences once and returns the shared revision',async()=>{
  const legacy={...preferences(),futuresFavorites:['xyz:NVDA']},f=setup({legacy});
  const first=await call(f.makeHandler());
  assert.equal(first.status,200);assert.equal(first.body.cloudEnabled,true);assert.equal(first.body.preferencesError,false);
  assert.equal(first.body.revision,'r0');assert.deepEqual(first.body.preferences.futuresFavorites,['xyz:NVDA']);
  const next={...preferences(),futuresFavorites:['xyz:TSLA']};
  assert.equal((await call(f.makeHandler(),save(next))).status,200);
  const second=await call(f.makeHandler());
  assert.equal(second.body.revision,'r1');assert.deepEqual(second.body.preferences.futuresFavorites,['xyz:TSLA']);
  assert.equal(f.legacyWrites,0);
});

test('simultaneous PC and mobile saves on separate handler instances cannot overwrite each other',async()=>{
  const f=setup({legacy:preferences()}),pc=f.makeHandler(),mobile=f.makeHandler();
  const [pcProfile,mobileProfile]=await Promise.all([call(pc),call(mobile)]);
  assert.equal(pcProfile.body.revision,mobileProfile.body.revision);
  const pcPrefs={...preferences(),futuresFavorites:['xyz:NVDA']};
  const mobilePrefs={...preferences(),cryptoFavorites:[1]};
  const replies=await Promise.all([call(pc,save(pcPrefs,pcProfile.body.revision)),call(mobile,save(mobilePrefs,mobileProfile.body.revision))]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  assert.equal(replies.find(r=>r.status===409).body.error.code,'preferences_conflict');
  const successful=replies.find(r=>r.status===200).body;
  assert.equal(successful.revision,'r1');assert.deepEqual(f.record.preferences,successful.preferences);
  const rejected=await call(mobile,save(mobilePrefs,mobileProfile.body.revision));
  assert.equal(rejected.status,409);assert.deepEqual(f.record.preferences,successful.preferences);
  const fresh=await call(mobile);
  const merged={...fresh.body.preferences,cryptoFavorites:[1]};
  assert.equal((await call(mobile,save(merged,fresh.body.revision))).status,200);
  assert.deepEqual(f.record.preferences.futuresFavorites,['xyz:NVDA']);assert.deepEqual(f.record.preferences.cryptoFavorites,[1]);
  assert.equal(f.legacyWrites,0);
});

test('revision-less and invalid-revision clients are rejected before any cloud write',async()=>{
  const f=setup();await call(f.makeHandler());
  for(const revision of [undefined,null,'','x'.repeat(201),'bad\nrevision',12]){
    const input=save(preferences());input.baseRevision=revision;
    const result=await call(f.makeHandler(),input);
    assert.equal(result.status,409);assert.equal(result.body.error.code,'preferences_conflict');
  }
  assert.equal(f.saves.length,0);assert.equal(f.legacyWrites,0);
});

test('owner mismatch and invalid preferences cannot reach the preference store',async()=>{
  const f=setup();await call(f.makeHandler());
  const other=await call(f.makeHandler(),{...save(preferences()),owner:'other-user'});
  assert.equal(other.status,409);assert.equal(other.body.error.code,'account_changed');
  const invalid=await call(f.makeHandler(),save({...preferences(),cryptoFavorites:[-1]}));
  assert.equal(invalid.status,400);assert.equal(invalid.body.error.code,'invalid_preferences');
  assert.equal(f.saves.length,0);
});

test('absence of an atomic store disables cloud writes even with a Descope management key',async()=>{
  const f=setup({storeEnabled:false}),handler=f.makeHandler();
  const profile=await call(handler);assert.equal(profile.status,200);assert.equal(profile.body.user.id,owner);
  assert.equal(profile.body.cloudEnabled,false);assert.equal(profile.body.revision,null);
  const result=await call(handler,save(preferences()));
  assert.equal(result.status,503);assert.equal(result.body.error.code,'cloud_unavailable');assert.equal(f.legacyWrites,0);
});

test('a cloud read failure preserves login and reports a sync error instead of device-only success',async()=>{
  const f=setup({legacy:preferences()}),handler=f.makeHandler();
  f.store.load=async()=>{throw Error('storage unavailable');};
  const result=await call(handler);
  assert.equal(result.status,200);assert.equal(result.body.user.id,owner);
  assert.equal(result.body.cloudEnabled,true);assert.equal(result.body.preferencesError,true);assert.equal(result.body.revision,null);
  assert.equal(result.headers['set-cookie'],undefined);
  const verified=await call(handler,{action:'verify',token:'magic-token',email:'test@example.test'});
  assert.equal(verified.status,200);assert.equal(verified.body.user.id,owner);assert.equal(verified.body.preferencesError,true);
  assert(verified.headers['set-cookie'].every(value=>!value.includes('Max-Age=0;')));
});

test('corrupt legacy preferences are preserved and cannot initialize the new cloud record',async()=>{
  const f=setup({legacy:'{broken-json'});
  const result=await call(f.makeHandler());
  assert.equal(result.status,200);assert.equal(result.body.cloudEnabled,true);assert.equal(result.body.preferencesError,true);
  assert.equal(result.body.revision,null);assert.equal(f.loads,1);assert.equal(f.record,null);assert.equal(f.legacyWrites,0);
});

test('legacy corruption after migration cannot hide a valid authoritative cloud record',async()=>{
  const f=setup({legacy:preferences()}),handler=f.makeHandler();await call(handler);
  const next={...preferences(),futuresFavorites:['xyz:NVDA'],cryptoFavorites:[1]};
  const saved=await call(handler,save(next));assert.equal(saved.status,200);
  f.user.customAttributes.hwmarketsPreferences='{broken-json';
  const result=await call(handler);
  assert.equal(result.status,200);assert.equal(result.body.preferencesError,false);assert.equal(result.body.revision,'r1');
  assert.deepEqual(result.body.preferences.futuresFavorites,['xyz:NVDA']);assert.deepEqual(result.body.preferences.cryptoFavorites,[1]);
  assert.equal(f.legacyWrites,0);
});

test('save failures return a sync-specific 503 and never fall back to Descope',async()=>{
  const f=setup({legacy:preferences()}),handler=f.makeHandler();await call(handler);
  f.store.save=async()=>{throw Error('timeout');};
  const result=await call(handler,save({...preferences(),compact:true}));
  assert.equal(result.status,503);assert.equal(result.body.error.code,'save_unavailable');assert.equal(result.headers['set-cookie'],undefined);
  assert.equal(f.record.preferences.compact,false);assert.equal(f.legacyWrites,0);
});

test('invalid cloud records fail closed without clearing the authenticated user',async()=>{
  const f=setup(),handler=f.makeHandler();
  for(const record of [{preferences:null},{revision:'r0'},{revision:'r0',preferences:{}}]){
    f.store.load=async()=>record;
    const result=await call(handler);
    assert.equal(result.status,200);assert.equal(result.body.user.id,owner);assert.equal(result.body.preferencesError,true);assert.equal(result.body.revision,null);
  }
  f.store.save=async()=>({saved:true,revision:'r1',preferences:{}});
  assert.equal((await call(handler,save(preferences()))).body.error.code,'save_unavailable');
});

test('signed-out profiles and unauthenticated saves keep their existing authentication semantics',async()=>{
  const f=setup(),handler=f.makeHandler();
  const signedOut=await call(handler,undefined,{authenticated:false});
  assert.equal(signedOut.status,200);assert.equal(signedOut.body.user,null);assert.equal(signedOut.body.cloudEnabled,true);assert.equal(f.loads,0);
  const denied=await call(handler,save(preferences()),{authenticated:false});
  assert.equal(denied.status,401);assert.equal(denied.body.error.code,'not_authenticated');assert.equal(f.saves.length,0);
});
