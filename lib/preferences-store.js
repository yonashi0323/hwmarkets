import {createHash} from 'node:crypto';
import {normalizePreferences} from './accounts.js';

const MAX_BYTES=16384;
const validRevision=value=>typeof value==='string'&&value.length>0&&value.length<=200&&!/[\u0000-\u001f\u007f]/.test(value);
const unavailable=()=>new Error('Preference storage unavailable');

function preferences(value){return value===null?null:normalizePreferences(value,{stored:true});}
function encode(value){
  const text=JSON.stringify({version:1,preferences:preferences(value)});
  if(Buffer.byteLength(text)>MAX_BYTES)throw unavailable();
  return text;
}
async function decode(result){
  if(result.statusCode!==200||!result.stream||!validRevision(result.blob?.etag)||result.blob.size>MAX_BYTES){
    await result.stream?.cancel();throw unavailable();
  }
  const reader=result.stream.getReader(),chunks=[];let size=0;
  try{
    while(true){
      const {value,done}=await reader.read();if(done)break;
      size+=value.byteLength;
      if(size>MAX_BYTES){await reader.cancel();throw unavailable();}
      chunks.push(Buffer.from(value));
    }
  }finally{reader.releaseLock();}
  const record=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if(!record||Array.isArray(record)||record.version!==1||Object.keys(record).some(key=>!['version','preferences'].includes(key))||!Object.hasOwn(record,'preferences'))throw unavailable();
  return {revision:result.blob.etag,preferences:preferences(record.preferences)};
}

// Only the server receives the Blob token. Each write uses the storage service's
// conditional update, so separate Vercel instances cannot both replace one revision.
export function createPreferenceStore({env=process.env,getSdk=()=>import('@vercel/blob')}={}){
  const token=env.BLOB_READ_WRITE_TOKEN;
  if(!token)return null;
  const keyFor=owner=>{
    if(typeof env.DESCOPE_PROJECT_ID!=='string'||!env.DESCOPE_PROJECT_ID||typeof owner!=='string'||!owner||owner.length>512)throw unavailable();
    const hash=createHash('sha256').update(JSON.stringify([env.DESCOPE_PROJECT_ID,owner])).digest('hex');
    return `hwmarkets-preferences/v1/${hash}.json`;
  };
  const options=signal=>({access:'private',token,abortSignal:signal});
  async function read(sdk,key,signal){
    const result=await sdk.get(key,{...options(signal),useCache:false});
    return result===null?null:decode(result);
  }
  return {
    async load(owner,legacyPreferences){
      const signal=AbortSignal.timeout(8000),sdk=await getSdk(),key=keyFor(owner);
      const current=await read(sdk,key,signal);if(current)return current;
      const text=encode(legacyPreferences);
      try{
        const created=await sdk.put(key,text,{...options(signal),contentType:'application/json',addRandomSuffix:false,allowOverwrite:false});
        if(!validRevision(created.etag))throw unavailable();
        return {revision:created.etag,preferences:preferences(legacyPreferences)};
      }catch(error){
        // An independently executing first login may have created the object.
        // Read its value; never retry creation with overwrite enabled.
        const winner=await read(sdk,key,signal);if(winner)return winner;
        throw error;
      }
    },
    async save(owner,baseRevision,value){
      if(!validRevision(baseRevision))throw unavailable();
      const signal=AbortSignal.timeout(8000),sdk=await getSdk(),key=keyFor(owner),text=encode(value);
      try{
        const result=await sdk.put(key,text,{...options(signal),contentType:'application/json',addRandomSuffix:false,allowOverwrite:true,ifMatch:baseRevision});
        if(!validRevision(result.etag))throw unavailable();
        return {saved:true,revision:result.etag,preferences:preferences(value)};
      }catch(error){
        if(error instanceof sdk.BlobPreconditionFailedError)return {saved:false};
        throw error;
      }
    }
  };
}
