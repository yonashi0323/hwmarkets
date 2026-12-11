import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import {createAccountHandler} from '../lib/accounts.js';

const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
const account=await readFile(new URL('../account.js',import.meta.url),'utf8');
// Run the real workspace and account code; only rendering, storage and HTTP are stubbed.
const workspaceSource=app.slice(0,app.indexOf('function toast(message)'))+
  '\nfunction repaintPreferences(){} function updateWatchCounts(){} function toast(){}';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const settle=async()=>{await tick();await tick();};
const waitForSave=async()=>{await new Promise(resolve=>setTimeout(resolve,720));await settle();};
const defaults=()=>({board:['nikkei'],favorites:['nikkei'],futuresFavorites:[],cryptoFavorites:[],watchView:'charts',compact:false,focusId:'nikkei'});
const cloud=()=>({configured:true,user:{id:'test-user',email:'test@example.test'},cloudEnabled:true,preferences:defaults(),revision:'r0'});
const accountKey='hwmarkets-account-v1:test-user';

function createTab(storage,{profile=cloud(),signedIn=false,onSave,transport}={}){
  const elements=new Map(),listeners=new Map(),sessionStorage=new Map(),requests=[];
  let failSave=false;
  class Element{
    constructor(id){this.id=id;this.listeners=new Map();this.children=[];this.value='';this.open=false;this.classList={toggle(){},add(){},remove(){}};}
    set innerHTML(value){
      this.html=value;for(const child of this.children)elements.delete(child.id);this.children=[];
      for(const match of value.matchAll(/<[a-z]+\b([^>]*)>/g)){
        const id=/\bid="([^"]+)"/.exec(match[1])?.[1];
        if(id){const child=new Element(id);elements.set(id,child);this.children.push(child);}
      }
    }
    get innerHTML(){return this.html||'';}
    setAttribute(){}
    addEventListener(type,handler){this.listeners.set(type,handler);}
    querySelector(){return new Element('button');}
    focus(){}
    showModal(){this.open=true;}
  }
  for(const id of ['accountDialog','accountContent','accountButton','signupButton','accountButtonLabel','accountTitle'])elements.set(id,new Element(id));
  const window={addEventListener:(type,handler)=>listeners.set(type,handler),dispatchEvent:event=>listeners.get(event.type)?.(event)};
  const document={querySelectorAll:()=>[],getElementById:id=>elements.get(id)||null,hidden:false,addEventListener:(type,handler)=>listeners.set('document:'+type,handler)};
  const context=vm.createContext({window,document,location:{hash:''},
    CustomEvent:class{constructor(type,options){this.type=type;this.detail=options?.detail;}},Event:class{constructor(type){this.type=type;}},
    localStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)},
    sessionStorage:{getItem:key=>sessionStorage.get(key),setItem:(key,value)=>sessionStorage.set(key,value),removeItem:key=>sessionStorage.delete(key)},
    setTimeout,clearTimeout,AbortController,fetch:async(_url,options)=>{
      const body=options.body?JSON.parse(options.body):null;requests.push(body);
      if(body?.action==='save'){
        if(failSave)return {ok:false,status:503,headers:{get:()=>null},json:async()=>({error:{code:'save_unavailable'}})};
        if(onSave)await onSave(body);
      }
      if(transport){
        const result=await transport(body);
        return {ok:result.status>=200&&result.status<300,status:result.status,headers:{get:()=>null},json:async()=>structuredClone(result.body)};
      }
      if(body?.action==='save'){
        if(body.baseRevision!==profile.revision)return {ok:false,status:409,headers:{get:()=>null},json:async()=>({error:{code:'preferences_conflict'}})};
        profile.preferences=structuredClone(body.preferences);
        profile.revision='r'+(Number(profile.revision.slice(1))+1);
      }
      return {ok:true,status:200,headers:{get:()=>null},json:async()=>body?.action==='save'?{saved:true,preferences:structuredClone(profile.preferences),revision:profile.revision}:body?.action==='logout'?{ok:true}:structuredClone(profile)};
    }});
  vm.runInContext(workspaceSource,context);
  if(signedIn)vm.runInContext(account,context);
  return {workspace:window.HWWorkspace,elements,requests,failSaves(){failSave=true;},storageEvent(key){listeners.get('storage')?.({key});},visibilityEvent(){listeners.get('document:visibilitychange')?.();},
    async click(id){assert(elements.has(id),'Missing button '+id);await elements.get(id).listeners.get('click')?.();await settle();}};
}

// Every client has its own handler (as on separate Vercel instances), while
// the mocked store shares one atomic compare-and-swap record. No live services.
function createServer(seed=defaults()){
  let sequence=0,record={revision:'r0',preferences:structuredClone(seed)};
  const store={
    async load(){return structuredClone(record);},
    async save(owner,expected,next){
      assert.equal(owner,'test-user');
      if(record.revision!==expected)return {saved:false};
      record={revision:'r'+ ++sequence,preferences:structuredClone(next)};
      return {saved:true,...structuredClone(record)};
    }
  };
  const sdk={validateSession:async jwt=>({jwt,token:{sub:'test-user'}}),me:async()=>({ok:true,data:{userId:'test-user',email:'test@example.test',verifiedEmail:true}})};
  return {
    get record(){return structuredClone(record);},
    edit(preferences){record={revision:'r'+ ++sequence,preferences:structuredClone(preferences)};},
    client({beforeSave}={}){
      const handler=createAccountHandler({env:{NODE_ENV:'production',DESCOPE_PROJECT_ID:'test-project'},getClient:async()=>sdk,preferenceStore:store});
      return async body=>{
        if(body?.action==='save'&&beforeSave)await beforeSave(body);
        let result;
        const request={method:body?'POST':'GET',headers:{origin:'https://orbit-markets-jp.vercel.app','content-type':'application/json',cookie:'__Host-hw-session=session; __Host-hw-refresh=refresh'},...(body?{body}:{})};
        const response={statusCode:0,setHeader(){},end(value){result={status:this.statusCode,body:JSON.parse(value)};}};
        await handler(request,response);return result;
      };
    }
  };
}

test('a stale second tab preserves another tab’s additions before its storage event arrives',()=>{
  const storage=new Map(),a=createTab(storage),b=createTab(storage);
  a.workspace.toggleWatch('futures','xyz:NVDA');b.workspace.toggleWatch('futures','xyz:TSLA');
  assert.deepEqual(JSON.parse(storage.get('orbit-markets-v1')).futuresFavorites,['xyz:NVDA','xyz:TSLA']);
  a.storageEvent('orbit-markets-v1');
  assert.deepEqual([...a.workspace.getWatchlist('futures')],['xyz:NVDA','xyz:TSLA']);
});

test('a removal in a stale tab preserves unrelated additions and scalar settings',()=>{
  const storage=new Map(),a=createTab(storage);
  a.workspace.applyPreferences({...defaults(),futuresFavorites:['xyz:NVDA']});
  const b=createTab(storage);
  a.workspace.applyPreferences({...defaults(),futuresFavorites:['xyz:NVDA','xyz:TSLA'],compact:true});
  b.workspace.toggleWatch('futures','xyz:NVDA');
  const result=JSON.parse(storage.get('orbit-markets-v1'));
  assert.deepEqual(result.futuresFavorites,['xyz:TSLA']);assert.equal(result.compact,true);
});

test('concurrent additions respect the limit without evicting an existing saved item',()=>{
  const storage=new Map(),a=createTab(storage);
  a.workspace.applyPreferences({...defaults(),futuresFavorites:Array.from({length:99},(_,i)=>'xyz:S'+i)});
  const b=createTab(storage);a.workspace.toggleWatch('futures','xyz:NVDA');
  assert.equal(b.workspace.toggleWatch('futures','xyz:TSLA'),false);
  const list=JSON.parse(storage.get('orbit-markets-v1')).futuresFavorites;
  assert.equal(list.length,100);assert(list.includes('xyz:NVDA'));
});

test('failed cloud saves survive reload and explicit retry clears the persistent pending state',async()=>{
  const storage=new Map(),profile=cloud(),a=createTab(storage,{signedIn:true,profile});await settle();
  a.failSaves();a.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();
  assert.match(a.elements.get('accountContent').innerHTML,/同期できませんでした/);
  assert(a.workspace.hasPendingSync());
  const b=createTab(storage,{signedIn:true,profile});await settle();
  assert.deepEqual([...b.workspace.getWatchlist('futures')],['xyz:NVDA']);
  assert.match(b.elements.get('accountContent').innerHTML,/未同期の変更/);
  assert.equal(b.requests.filter(body=>body?.action==='save').length,0);
  await b.click('accountSyncRetry');await waitForSave();
  assert.equal(b.workspace.hasPendingSync(),false);
  assert.deepEqual(profile.preferences.futuresFavorites,['xyz:NVDA']);
  const c=createTab(storage,{signedIn:true,profile});await settle();
  assert.deepEqual([...c.workspace.getWatchlist('futures')],['xyz:NVDA']);
  assert.equal(c.workspace.hasPendingSync(),false);
});

test('an older save acknowledgement does not mark a newer revision as synced',()=>{
  const storage=new Map(),a=createTab(storage);a.workspace.setOwner('test-user');
  a.workspace.toggleWatch('futures','xyz:NVDA');const older=a.workspace.getSyncSnapshot();
  a.workspace.toggleWatch('futures','xyz:TSLA');const newer=a.workspace.getSyncSnapshot();
  assert.equal(a.workspace.acknowledgeSync(newer),true);
  assert.equal(a.workspace.acknowledgeSync(older),false);
  assert.deepEqual(JSON.parse(storage.get(accountKey)).futuresFavorites,['xyz:NVDA','xyz:TSLA']);
  assert.equal(a.workspace.acknowledgeSync(newer),true);
});

test('an edit during an in-flight save is sent next and sync metadata never reaches the API',async()=>{
  const storage=new Map(),profile=cloud();let release,calls=0;
  const a=createTab(storage,{signedIn:true,profile,onSave:()=>++calls===1?new Promise(resolve=>{release=resolve;}):undefined});await settle();
  a.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();assert(release);
  a.workspace.toggleWatch('futures','xyz:TSLA');release();await settle();await settle();
  const saves=a.requests.filter(body=>body?.action==='save');
  assert.equal(saves.length,2);assert.deepEqual(saves[1].preferences.futuresFavorites,['xyz:NVDA','xyz:TSLA']);
  assert(saves.every(body=>!Object.keys(body.preferences).some(key=>key.startsWith('_'))));
  assert.equal(a.workspace.hasPendingSync(),false);
  await waitForSave();assert.equal(a.requests.filter(body=>body?.action==='save').length,2);
});

test('pending state and storage events stay within their account and guest workspaces',()=>{
  const storage=new Map(),a=createTab(storage);a.workspace.toggleWatch('futures','xyz:GUEST');
  a.workspace.setOwner('test-user');a.workspace.toggleWatch('futures','xyz:NVDA');
  const pending=a.workspace.getSyncSnapshot();a.workspace.setOwner('other-user');
  a.storageEvent(accountKey);assert.deepEqual([...a.workspace.getWatchlist('futures')],[]);
  assert.equal(a.workspace.hasPendingSync(),false);
  a.workspace.setOwner('test-user');assert(a.workspace.hasPendingSync());
  assert.deepEqual([...a.workspace.getWatchlist('futures')],['xyz:NVDA']);
  a.workspace.acknowledgeSync(pending);a.workspace.setOwner(null);
  assert.deepEqual([...a.workspace.getWatchlist('futures')],['xyz:GUEST']);
  assert.equal(a.workspace.hasPendingSync(),false);
});

test('cloud preferences cannot replace a pending local edit and legacy records still load',()=>{
  const storage=new Map([[accountKey,JSON.stringify({...defaults(),futuresFavorites:['xyz:LEGACY']})]]);
  const a=createTab(storage);a.workspace.setOwner('test-user');assert.equal(a.workspace.hasPendingSync(),false);
  a.workspace.toggleWatch('futures','xyz:NVDA');
  a.workspace.applyPreferences(defaults(),{fromCloud:true});
  assert.deepEqual([...a.workspace.getWatchlist('futures')],['xyz:LEGACY','xyz:NVDA']);
  assert(a.workspace.hasPendingSync());
});

test('cross-tab changes remain device-only when cloud sync is disabled',async()=>{
  const storage=new Map(),profile={...cloud(),cloudEnabled:false};
  const a=createTab(storage,{signedIn:true,profile}),b=createTab(storage,{signedIn:true,profile});await settle();
  a.workspace.toggleWatch('futures','xyz:NVDA');b.storageEvent(accountKey);
  assert.deepEqual([...b.workspace.getWatchlist('futures')],['xyz:NVDA']);
  assert.match(b.elements.get('accountContent').innerHTML,/このブラウザに保存しました/);
  assert.equal(b.requests.filter(body=>body?.action==='save').length,0);
});

test('independent PC and mobile stores rebase stale additions and save both only after explicit retry',async()=>{
  const server=createServer(),pc=createTab(new Map(),{signedIn:true,transport:server.client()}),mobile=createTab(new Map(),{signedIn:true,transport:server.client()});await settle();
  pc.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();
  mobile.workspace.toggleWatch('futures','xyz:TSLA');await waitForSave();
  assert.deepEqual(server.record.preferences.futuresFavorites,['xyz:NVDA']);
  assert.deepEqual([...mobile.workspace.getWatchlist('futures')],['xyz:NVDA','xyz:TSLA']);
  assert.match(mobile.elements.get('accountContent').innerHTML,/変更を統合して保存/);
  assert.equal(mobile.requests.filter(body=>body?.action==='save').length,1);
  await mobile.click('accountSyncRetry');await waitForSave();
  assert.deepEqual(server.record.preferences.futuresFavorites,['xyz:NVDA','xyz:TSLA']);assert.equal(mobile.workspace.hasPendingSync(),false);
  const saves=mobile.requests.filter(body=>body?.action==='save');
  assert.deepEqual(saves.map(body=>body.baseRevision),['r0','r1']);
  assert(saves.every(body=>!Object.keys(body.preferences).some(key=>key.startsWith('_'))));
});

test('a remote deletion is not resurrected by an unrelated stale mobile addition',async()=>{
  const server=createServer({...defaults(),futuresFavorites:['xyz:NVDA']});
  const pc=createTab(new Map(),{signedIn:true,transport:server.client()}),mobile=createTab(new Map(),{signedIn:true,transport:server.client()});await settle();
  pc.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();
  mobile.workspace.toggleWatch('futures','xyz:TSLA');await waitForSave();
  assert.deepEqual([...mobile.workspace.getWatchlist('futures')],['xyz:TSLA']);
  await mobile.click('accountSyncRetry');await waitForSave();
  assert.deepEqual(server.record.preferences.futuresFavorites,['xyz:TSLA']);
});

test('a stale local deletion preserves another device addition',async()=>{
  const server=createServer({...defaults(),futuresFavorites:['xyz:NVDA']});
  const pc=createTab(new Map(),{signedIn:true,transport:server.client()}),mobile=createTab(new Map(),{signedIn:true,transport:server.client()});await settle();
  pc.workspace.toggleWatch('futures','xyz:TSLA');await waitForSave();
  mobile.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();
  assert.deepEqual([...mobile.workspace.getWatchlist('futures')],['xyz:TSLA']);
  await mobile.click('accountSyncRetry');await waitForSave();
  assert.deepEqual(server.record.preferences.futuresFavorites,['xyz:TSLA']);
});

test('offline reload retains the original cloud base and merges newer remote changes',async()=>{
  const storage=new Map(),server=createServer(),a=createTab(storage,{signedIn:true,transport:server.client()});await settle();
  a.failSaves();a.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();
  assert.equal(JSON.parse(storage.get(accountKey))._cloud.revision,'r0');
  server.edit({...defaults(),futuresFavorites:['xyz:TSLA']});
  const reloaded=createTab(storage,{signedIn:true,transport:server.client()});await settle();
  assert.deepEqual([...reloaded.workspace.getWatchlist('futures')],['xyz:TSLA','xyz:NVDA']);
  assert.equal(reloaded.workspace.getCloudSnapshot().revision,'r1');assert(reloaded.workspace.hasPendingSync());
  assert.equal(reloaded.requests.filter(body=>body?.action==='save').length,0);
  await reloaded.click('accountSyncRetry');await waitForSave();
  assert.deepEqual(server.record.preferences.futuresFavorites,['xyz:TSLA','xyz:NVDA']);assert.equal(reloaded.workspace.hasPendingSync(),false);
});

test('scalar conflicts keep the edited local value and retain untouched remote settings until explicit save',async()=>{
  const server=createServer(),pc=createTab(new Map(),{signedIn:true,transport:server.client()}),mobile=createTab(new Map(),{signedIn:true,transport:server.client()});await settle();
  pc.workspace.applyPreferences({...defaults(),focusId:'gold',compact:true},{notify:true});await waitForSave();
  mobile.workspace.applyPreferences({...defaults(),focusId:'sp500',watchView:'list'},{notify:true});await waitForSave();
  const merged=mobile.workspace.getPreferences();
  assert.equal(merged.focusId,'sp500');assert.equal(merged.compact,true);assert.equal(merged.watchView,'list');
  assert.equal(server.record.preferences.focusId,'gold');assert.equal(server.record.preferences.watchView,'charts');
  await mobile.click('accountSyncRetry');await waitForSave();
  assert.equal(server.record.preferences.focusId,'sp500');assert.equal(server.record.preferences.compact,true);assert.equal(server.record.preferences.watchView,'list');
});

test('late save acknowledgements cannot roll back a newer cloud base adopted by another tab',()=>{
  const storage=new Map(),a=createTab(storage),b=createTab(storage);
  a.workspace.setOwner('test-user');b.workspace.setOwner('test-user');
  a.workspace.acceptCloudSnapshot(defaults(),'r0');a.workspace.toggleWatch('futures','xyz:NVDA');
  const oldSnapshot=a.workspace.getSyncSnapshot();
  const newer={...defaults(),futuresFavorites:['xyz:NVDA','xyz:TSLA']};
  b.workspace.acceptCloudSnapshot(newer,'r2',{replace:true});
  assert.equal(a.workspace.acknowledgeCloudSync(oldSnapshot,{...defaults(),futuresFavorites:['xyz:NVDA']},'r1'),false);
  assert.equal(a.workspace.getCloudSnapshot().revision,'r2');assert.equal(a.workspace.hasPendingSync(),false);
  assert.deepEqual(JSON.parse(storage.get(accountKey)).futuresFavorites,['xyz:NVDA','xyz:TSLA']);
  b.workspace.toggleWatch('crypto',1);
  assert.equal(a.workspace.acknowledgeCloudSync(oldSnapshot,{...defaults(),futuresFavorites:['xyz:NVDA']},'r1'),false);
  assert.equal(a.workspace.getCloudSnapshot().revision,'r2');assert.equal(a.workspace.hasPendingSync(),true);
});

test('a cross-device merge above the limit retains the complete local draft and requires a choice',async()=>{
  const seed={...defaults(),futuresFavorites:Array.from({length:99},(_,i)=>'xyz:S'+i)},server=createServer(seed);
  const pc=createTab(new Map(),{signedIn:true,transport:server.client()}),mobile=createTab(new Map(),{signedIn:true,transport:server.client()});await settle();
  pc.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();
  mobile.workspace.toggleWatch('futures','xyz:TSLA');await waitForSave();
  assert.equal(mobile.workspace.getWatchlist('futures').length,100);assert(mobile.workspace.getWatchlist('futures').includes('xyz:TSLA'));
  assert(!mobile.workspace.getWatchlist('futures').includes('xyz:NVDA'));assert.equal(mobile.workspace.getCloudSnapshot().revision,'r0');
  assert.match(mobile.elements.get('accountContent').innerHTML,/登録上限/);
  assert(mobile.elements.has('accountSyncUseCloud'));assert(mobile.elements.has('accountSyncKeepLocal'));
  assert.equal(mobile.requests.filter(body=>body?.action==='save').length,1);
  await mobile.click('accountSyncUseCloud');
  assert(mobile.workspace.getWatchlist('futures').includes('xyz:NVDA'));assert(!mobile.workspace.getWatchlist('futures').includes('xyz:TSLA'));
  assert.equal(mobile.workspace.hasPendingSync(),false);assert.equal(mobile.requests.filter(body=>body?.action==='save').length,1);
});

test('a pre-upgrade draft with no common base cannot silently replace cloud preferences',async()=>{
  const draft={...defaults(),futuresFavorites:['xyz:TSLA'],_syncRevision:'legacy-local-draft'},storage=new Map([[accountKey,JSON.stringify(draft)]]);
  const server=createServer({...defaults(),futuresFavorites:['xyz:NVDA']}),tab=createTab(storage,{signedIn:true,transport:server.client()});await settle();
  assert.deepEqual([...tab.workspace.getWatchlist('futures')],['xyz:TSLA']);assert.equal(tab.workspace.getCloudSnapshot(),null);
  assert(tab.elements.has('accountSyncUseCloud'));assert(tab.elements.has('accountSyncKeepLocal'));
  assert.equal(tab.requests.filter(body=>body?.action==='save').length,0);
  assert.deepEqual(server.record.preferences.futuresFavorites,['xyz:NVDA']);
  await tab.click('accountSyncKeepLocal');await waitForSave();
  assert.deepEqual(server.record.preferences.futuresFavorites,['xyz:TSLA']);assert.equal(tab.workspace.hasPendingSync(),false);
  assert.equal(tab.requests.find(body=>body?.action==='save').baseRevision,'r0');
});

test('repeated concurrent conflicts perform one write attempt per explicit retry and preserve both drafts',async()=>{
  const server=createServer();let competing=0;
  const transport=server.client({beforeSave:()=>{const latest=server.record.preferences;server.edit({...latest,cryptoFavorites:[...latest.cryptoFavorites,++competing]});}});
  const tab=createTab(new Map(),{signedIn:true,transport});await settle();
  tab.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();
  for(let attempts=1;attempts<=3;attempts++){
    assert.equal(tab.requests.filter(body=>body?.action==='save').length,attempts);
    assert.deepEqual(server.record.preferences.futuresFavorites,[]);assert.deepEqual([...tab.workspace.getWatchlist('futures')],['xyz:NVDA']);
    assert.deepEqual([...tab.workspace.getWatchlist('crypto')],Array.from({length:attempts},(_,i)=>i+1));
    assert(tab.workspace.hasPendingSync());assert(tab.elements.has('accountSyncRetry'));
    if(attempts<3){await tab.click('accountSyncRetry');await waitForSave();}
  }
  await waitForSave();assert.equal(tab.requests.filter(body=>body?.action==='save').length,3);
});

test('a storage interleaving cannot pair stale preferences with a newer cloud token',()=>{
  const storage=new Map(),tab=createTab(storage);tab.workspace.setOwner('test-user');
  tab.workspace.acceptCloudSnapshot(defaults(),'r0');tab.workspace.toggleWatch('futures','xyz:NVDA');
  const newer={...defaults(),futuresFavorites:['xyz:NVDA','xyz:TSLA']};
  const newerRecord=JSON.stringify({...newer,_cloud:{revision:'r1',preferences:newer}});
  let armed=true;
  storage.get=key=>{
    const value=Map.prototype.get.call(storage,key);
    // Another context commits immediately after this read. A second read of
    // the account record would now see r1 paired with different preferences.
    if(armed&&key===accountKey){armed=false;Map.prototype.set.call(storage,key,newerRecord);}
    return value;
  };
  const snapshot=tab.workspace.getSyncSnapshot();
  assert.deepEqual([...snapshot.preferences.futuresFavorites],['xyz:NVDA']);
  assert.equal(snapshot.cloudRevision,'r0');assert.equal(snapshot.cloud.revision,'r0');
  assert.equal(JSON.parse(storage.get(accountKey))._cloud.revision,'r1');
});

test('rebasing uses the common ancestor captured with the draft despite an interleaved storage update',()=>{
  const storage=new Map(),tab=createTab(storage);tab.workspace.setOwner('test-user');
  tab.workspace.acceptCloudSnapshot(defaults(),'r0');tab.workspace.toggleWatch('futures','xyz:NVDA');
  const newer={...defaults(),futuresFavorites:['xyz:NVDA','xyz:TSLA']};
  let armed=true;
  storage.get=key=>{
    const value=Map.prototype.get.call(storage,key);
    if(armed&&key===accountKey){armed=false;Map.prototype.set.call(storage,key,JSON.stringify({...newer,_cloud:{revision:'r1',preferences:newer}}));}
    return value;
  };
  const result=tab.workspace.acceptCloudSnapshot({...newer,cryptoFavorites:[1]},'r2');
  assert.equal(result.needsChoice,false);
  assert.deepEqual([...tab.workspace.getWatchlist('futures')],['xyz:NVDA','xyz:TSLA']);
  assert.deepEqual([...tab.workspace.getWatchlist('crypto')],[1]);
});

test('edits made during a conflicting in-flight save survive the rebase and explicit retry',async()=>{
  const server=createServer();let release,first=true;
  const transport=server.client({beforeSave:()=>{
    if(!first)return;first=false;return new Promise(resolve=>{release=resolve;});
  }});
  const tab=createTab(new Map(),{signedIn:true,transport});await settle();
  tab.workspace.toggleWatch('futures','xyz:NVDA');await waitForSave();assert(release);
  tab.workspace.toggleWatch('futures','xyz:TSLA');
  server.edit({...defaults(),cryptoFavorites:[1]});release();await settle();await settle();
  assert.deepEqual([...tab.workspace.getWatchlist('futures')],['xyz:NVDA','xyz:TSLA']);
  assert.deepEqual([...tab.workspace.getWatchlist('crypto')],[1]);
  assert.equal(tab.requests.filter(body=>body?.action==='save').length,1);
  await tab.click('accountSyncRetry');await waitForSave();
  assert.deepEqual(server.record.preferences.futuresFavorites,['xyz:NVDA','xyz:TSLA']);assert.deepEqual(server.record.preferences.cryptoFavorites,[1]);
  assert.equal(tab.workspace.hasPendingSync(),false);
});

