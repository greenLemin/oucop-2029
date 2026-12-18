"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import type {StudyItem} from "@/lib/finals/study-items";
import {courseApi} from "@/lib/finals/links";
type Entry={key:string;owner:string;course:string;item:StudyItem;pending:boolean};
export type StudyImportResult={imported:number;failed:number;error:string};
export type PendingGuestStudy={course:string;id:string;updatedAt:number};
const MAX_BATCH_ITEMS=20;
const MAX_BATCH_BYTES=500_000;
const key=(owner:string,course:string,id:string)=>JSON.stringify([owner,course,id]);
const guest="guest";
const payloadBytes=(account:string,items:StudyItem[])=>new TextEncoder().encode(JSON.stringify({account,items})).byteLength;
function chunkItems(account:string,items:StudyItem[]):StudyItem[][]{
  const batches:StudyItem[][]=[];
  let current:StudyItem[]=[];
  for(const item of items){
    const candidate=[...current,item];
    if(current.length>0&&(candidate.length>MAX_BATCH_ITEMS||payloadBytes(account,candidate)>MAX_BATCH_BYTES)){
      batches.push(current);
      current=[item];
    }else{
      current=candidate;
    }
  }
  if(current.length>0)batches.push(current);
  return batches;
}
function store<T>(mode:IDBTransactionMode, fn:(s:IDBObjectStore)=>IDBRequest<T>){
  return new Promise<T>((resolve,reject)=>{
    const open=indexedDB.open("finals-study-v1",1);
    open.onupgradeneeded=()=>open.result.createObjectStore("items",{keyPath:"key"}).createIndex("scope",["owner","course"]);
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result,tx=db.transaction("items",mode),r=fn(tx.objectStore("items"));
      tx.oncomplete=()=>{db.close();resolve(r.result)};
      tx.onabort=()=>{db.close();reject(tx.error)};
    };
  });
}
function deleteUnchangedGuestEntry(entry:Entry):Promise<boolean>{
  return new Promise((resolve,reject)=>{
    const open=indexedDB.open("finals-study-v1",1);
    open.onupgradeneeded=()=>open.result.createObjectStore("items",{keyPath:"key"}).createIndex("scope",["owner","course"]);
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      let deleted=false;
      const db=open.result,tx=db.transaction("items","readwrite"),os=tx.objectStore("items"),r=os.get(entry.key);
      r.onsuccess=()=>{
        const current=r.result as Entry|undefined;
        if(current?.item.updatedAt===entry.item.updatedAt){os.delete(entry.key);deleted=true;}
      };
      tx.oncomplete=()=>{db.close();resolve(deleted)};
      tx.onabort=()=>{db.close();reject(tx.error)};
    };
  });
}
const list=(owner:string,course:string):Promise<Entry[]>=>store("readonly",s=>s.index("scope").getAll([owner,course]));
const put=(owner:string,course:string,item:StudyItem,pending:boolean)=>store("readwrite",s=>s.put({key:key(owner,course,item.id),owner,course,item,pending}));
const visible=(entries:Entry[])=>entries.map(e=>e.item).filter(i=>!i.deleted).sort((a,b)=>b.updatedAt-a.updatedAt);
type SyncResult=StudyImportResult&{status:string};
async function sync(course:string,ready?:(account:string,items:StudyItem[])=>void):Promise<SyncResult>{
  const path=courseApi(course)+"/study";
  let after="",owner="";
  const remote=new Map<string,StudyItem>();
  do {
    const r=await fetch(path+"?after="+encodeURIComponent(after),{cache:"no-store"});
    if(!r.ok)throw Error("Sync unavailable");
    const page=await r.json() as {account:string|null;items:StudyItem[];next:string};
    if(!page.account){ready?.(guest,visible(await list(guest,course)));return {status:"Saved on this device",imported:0,failed:0,error:""}}
    if(owner&&owner!==page.account)throw Error("Account changed");
    owner=page.account;
    for(const item of page.items)remote.set(item.id,item);
    after=page.next;
  }while(after);
  const local=await list(owner,course),imports=await list(guest,course);
  const importById=new Map<string,Entry>(imports.map(e=>[e.item.id,e]));
  const serverRemote=new Map(remote);
  const pending=new Map<string,StudyItem>();
  for(const entry of [...local,...imports]){
    const item=entry.item;
    if((remote.get(item.id)?.updatedAt??-1)<item.updatedAt){
      pending.set(item.id,item);remote.set(item.id,item);
    }
  }
  for(const item of serverRemote.values())if(!local.some(e=>e.item.id===item.id&&e.item.updatedAt>=item.updatedAt))
    await put(owner,course,item,false);
  ready?.(owner,visible(await list(owner,course)));
  // Clear guest entries already superseded by newer remote items without sending empty POST requests.
  for(const entry of imports){
    if(!pending.has(entry.item.id))await deleteUnchangedGuestEntry(entry);
  }
  let imported=0,failed=0,error="";
  async function uploadBatch(batch:StudyItem[]):Promise<void>{
    if(!batch.length)return;
    const body=JSON.stringify({account:owner,items:batch});
    if(new TextEncoder().encode(body).byteLength>MAX_BATCH_BYTES){
      if(batch.length>1){
        const mid=Math.floor(batch.length/2);
        await uploadBatch(batch.slice(0,mid));
        await uploadBatch(batch.slice(mid));
        return;
      }
      failed+=1;
      error||="A study item is too large to sync.";
      return;
    }
    const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body});
    if(r.status===400||r.status===409){
      if(batch.length>1){
        const mid=Math.floor(batch.length/2);
        await uploadBatch(batch.slice(0,mid));
        await uploadBatch(batch.slice(mid));
        return;
      }
      failed+=1;
      let detail=r.status===409?"Refresh to sync these study items.":"Invalid study update.";
      try{
        const data=await r.json() as {error?:unknown};
        if(typeof data?.error==="string"&&data.error)detail=data.error;
      }catch{}
      error||=detail;
      return;
    }
    if(!r.ok)throw Error("Sync delayed");
    for(const item of batch){
      await put(owner,course,item,false);
      const guestEntry=importById.get(item.id);
      if(guestEntry&&await deleteUnchangedGuestEntry(guestEntry))imported+=1;
    }
  }
  const batches=chunkItems(owner,[...pending.values()]);
  try{
    for(const batch of batches)await uploadBatch(batch);
  }catch(cause){
    const remaining=await list(guest,course).catch(()=>[]);
    failed+=remaining.filter(e=>pending.has(e.item.id)).length||1;
    error||=cause instanceof Error?cause.message:"Sync delayed";
  }
  if(imported>0)ready?.(owner,visible(await list(owner,course)));
  return {status:failed>0||error?"Saved locally · retry when online":"Synced",imported,failed,error};
}
const ongoing=new Map<string,Promise<unknown>>();
function serialize<T>(course:string,fn:()=>Promise<T>){
  const job=(ongoing.get(course)??Promise.resolve()).catch(()=>{}).then(fn);
  ongoing.set(course,job);return job;
}
export async function listPendingGuestStudy():Promise<PendingGuestStudy[]>{
  if(typeof indexedDB==="undefined")return [];
  const rows=await store("readonly",s=>s.getAll()) as Entry[];
  return rows.filter(e=>e.owner===guest)
    .map(e=>({course:e.course,id:e.item.id,updatedAt:e.item.updatedAt}))
    .sort((a,b)=>a.course.localeCompare(b.course)||a.id.localeCompare(b.id)||a.updatedAt-b.updatedAt);
}
export async function countPendingGuestStudy():Promise<number>{
  return (await listPendingGuestStudy()).length;
}
export async function clearGuestStudy():Promise<void>{
  if(typeof indexedDB==="undefined")return;
  const rows=await store("readonly",s=>s.getAll()) as Entry[];
  const guestKeys=rows.filter(e=>e.owner===guest).map(e=>e.key);
  if(!guestKeys.length)return;
  await new Promise<void>((resolve,reject)=>{
    const open=indexedDB.open("finals-study-v1",1);
    open.onupgradeneeded=()=>open.result.createObjectStore("items",{keyPath:"key"}).createIndex("scope",["owner","course"]);
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result,tx=db.transaction("items","readwrite"),os=tx.objectStore("items");
      for(const k of guestKeys)os.delete(k);
      tx.oncomplete=()=>{db.close();resolve()};
      tx.onabort=()=>{db.close();reject(tx.error)};
    };
  });
}
export async function importStudy():Promise<StudyImportResult>{
  if(typeof indexedDB==="undefined")return {imported:0,failed:0,error:""};
  let rows:Entry[];
  try{
    rows=await store("readonly",s=>s.getAll()) as Entry[];
  }catch{
    return {imported:0,failed:0,error:"Could not read local study items."};
  }
  const guestRows=rows.filter(e=>e.owner===guest);
  if(!guestRows.length)return {imported:0,failed:0,error:""};
  const courses=[...new Set(guestRows.map(e=>e.course))];
  let imported=0,failed=0,error="";
  for(const course of courses){
    try{
      const result=await serialize(course,()=>sync(course));
      imported+=result.imported;
      failed+=result.failed;
      if(result.error&&!error)error=result.error;
    }catch(cause){
      failed+=guestRows.filter(e=>e.course===course).length;
      if(!error)error=cause instanceof Error?cause.message:"Study items could not be synced.";
    }
  }
  return {imported,failed,error};
}
export function useStudy(course:string){
  const [items,setItems]=useState<StudyItem[]>([]),[status,setStatus]=useState("Loading…");
  const owner=useRef(""),dirty=useRef(0),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const refresh=useCallback(()=>{
    if(!course)return;
    const revision=dirty.current;
    void serialize(course,()=>sync(course,(account,values)=>{
      owner.current=account;if(dirty.current===revision)setItems(values);
    })).then(result=>{if(revision===dirty.current)setStatus(result.status)}).catch(()=>setStatus(owner.current?"Saved locally · retry when online":"Study storage unavailable. Reload to retry."));
  },[course]);
  useEffect(()=>{
    refresh(); window.addEventListener("online",refresh);
    return ()=>window.removeEventListener("online",refresh);
  },[refresh]);
  function save(item:StudyItem){
    if(!owner.current){setStatus("Still loading. Try again shortly.");return}
    const revision=++dirty.current,account=owner.current;
    const next={...item,updatedAt:Math.max(Date.now(),(items.find(i=>i.id===item.id)?.updatedAt??0)+1)};
    setItems(prev=>[next,...prev.filter(i=>i.id!==item.id)].filter(i=>!i.deleted));
    setStatus("Saving…");
    void serialize(course,()=>put(account,course,next,true)).then(()=>{
      if(dirty.current!==revision)return;
      setStatus("Saved on this device");
      if(account!==guest){clearTimeout(timer.current);timer.current=setTimeout(refresh,450)}
    }).catch(()=>setStatus("Could not save. Check device storage."));
  }
  function remove(id:string){const item=items.find(i=>i.id===id);if(item)save({...item,deleted:true,title:"",body:"",sources:[],href:undefined})}
  return {items,save,remove,status};
}
