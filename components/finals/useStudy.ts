"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import type {StudyItem} from "@/lib/finals/study-items";
import {courseApi} from "@/lib/finals/links";
type Entry={key:string;owner:string;course:string;item:StudyItem;pending:boolean};
const key=(owner:string,course:string,id:string)=>JSON.stringify([owner,course,id]);
const guest="guest";
function store<T>(mode:IDBTransactionMode, fn:(s:IDBObjectStore)=>IDBRequest<T>){
  return new Promise<T>((resolve,reject)=>{
    const open=indexedDB.open("finals-study-v1",1);
    open.onupgradeneeded=()=>{
      const db=open.result;
      if(!db.objectStoreNames.contains("items"))
        db.createObjectStore("items",{keyPath:"key"}).createIndex("scope",["owner","course"]);
    };
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result,tx=db.transaction("items",mode),r=fn(tx.objectStore("items"));
      tx.oncomplete=()=>{db.close();resolve(r.result)};
      tx.onerror=()=>{db.close();reject(tx.error)};
      tx.onabort=()=>{db.close();reject(tx.error)};
    };
  });
}
function deleteGuestEntryIfUnchanged(entry:Entry):Promise<boolean>{
  return new Promise<boolean>((resolve,reject)=>{
    const open=indexedDB.open("finals-study-v1",1);
    open.onupgradeneeded=()=>{
      const db=open.result;
      if(!db.objectStoreNames.contains("items"))
        db.createObjectStore("items",{keyPath:"key"}).createIndex("scope",["owner","course"]);
    };
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result,tx=db.transaction("items","readwrite"),itemsStore=tx.objectStore("items");
      let deleted=false;
      const r=itemsStore.get(entry.key);
      r.onsuccess=()=>{
        const current=r.result as Entry|undefined;
        if(current&&current.item.updatedAt===entry.item.updatedAt){
          itemsStore.delete(entry.key);
          deleted=true;
        }
      };
      tx.oncomplete=()=>{db.close();resolve(deleted)};
      tx.onerror=()=>{db.close();reject(tx.error)};
      tx.onabort=()=>{db.close();reject(tx.error)};
    };
  });
}
const list=(owner:string,course:string):Promise<Entry[]>=>store("readonly",s=>s.index("scope").getAll([owner,course]));
const put=(owner:string,course:string,item:StudyItem,pending:boolean)=>store("readwrite",s=>s.put({key:key(owner,course,item.id),owner,course,item,pending}));
const visible=(entries:Entry[])=>entries.map(e=>e.item).filter(i=>!i.deleted).sort((a,b)=>b.updatedAt-a.updatedAt);

export type StudyImportResult={
  imported:number;
  rejected:number;
  errors:string[];
};

type CourseSyncResult={
  status:string;
  account:string|null;
  imported:number;
  rejected:number;
  transientErrors:string[];
};

const rejectedStatuses=new Set([400,404,409,413,422]);

async function sync(
  course:string,
  ready?:(account:string,items:StudyItem[])=>void,
  onGuestItemRemoved?:(count:number)=>void,
):Promise<CourseSyncResult>{
  const path=courseApi(course)+"/study";
  let after="",owner="";
  const remote=new Map<string,StudyItem>();
  do {
    const r=await fetch(path+"?after="+encodeURIComponent(after),{cache:"no-store"});
    if(r.status===404){
      const guestEntries=await list(guest,course);
      if(!ready)return {status:"Sync delayed",account:null,imported:0,rejected:guestEntries.length,transientErrors:[]};
      throw Error("Sync unavailable");
    }
    if(!r.ok)throw Error("Sync unavailable");
    const page=await r.json() as {account:string|null;items:StudyItem[];next:string};
    if(!page.account){
      ready?.(guest,visible(await list(guest,course)));
      return {status:"Saved on this device",account:null,imported:0,rejected:0,transientErrors:[]};
    }
    if(owner&&owner!==page.account)throw Error("Account changed");
    owner=page.account;
    for(const item of page.items)remote.set(item.id,item);
    after=page.next;
  }while(after);

  const local=await list(owner,course),imports=await list(guest,course);
  const guestById=new Map(imports.map(entry=>[entry.item.id,entry]));

  for(const item of remote.values()){
    if(!local.some(e=>e.item.id===item.id&&e.item.updatedAt>=item.updatedAt)){
      await put(owner,course,item,false);
    }
  }
  ready?.(owner,visible(await list(owner,course)));

  const pending=new Map<string,{item:StudyItem;fromGuest:boolean}>();
  for(const entry of local){
    if((remote.get(entry.item.id)?.updatedAt??-1)<entry.item.updatedAt){
      pending.set(entry.item.id,{item:entry.item,fromGuest:false});
    }
  }
  for(const entry of imports){
    const remoteUpdatedAt=remote.get(entry.item.id)?.updatedAt??-1;
    const localPendingUpdatedAt=pending.get(entry.item.id)?.item.updatedAt??-1;
    if(entry.item.updatedAt>Math.max(remoteUpdatedAt,localPendingUpdatedAt)){
      pending.set(entry.item.id,{item:entry.item,fromGuest:true});
    }else if(remoteUpdatedAt>=entry.item.updatedAt){
      if(await deleteGuestEntryIfUnchanged(entry))onGuestItemRemoved?.(1);
    }
  }

  let imported=0,rejected=0,hasFailure=false;
  const transientErrors:string[]=[];

  for(const [id,{item,fromGuest}] of pending){
    const guestEntry=guestById.get(id);
    try{
      const r=await fetch(path,{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({account:owner,items:[item]}),
      });
      if(r.ok){
        await put(owner,course,item,false);
        if(guestEntry){
          if(await deleteGuestEntryIfUnchanged(guestEntry))onGuestItemRemoved?.(1);
        }
        if(fromGuest)imported++;
      }else if(rejectedStatuses.has(r.status)){
        hasFailure=true;
        if(guestEntry)rejected++;
      }else{
        hasFailure=true;
        transientErrors.push("Guest study sync was interrupted. Remaining items are safe in this browser.");
      }
    }catch{
      hasFailure=true;
      transientErrors.push("Guest study sync was interrupted. Remaining items are safe in this browser.");
    }
  }

  if(imported>0){
    ready?.(owner,visible(await list(owner,course)));
  }

  return {
    status:hasFailure?"Saved locally · retry when online":"Synced",
    account:owner,
    imported,
    rejected,
    transientErrors:[...new Set(transientErrors)],
  };
}
const ongoing=new Map<string,Promise<unknown>>();
function serialize<T>(course:string,fn:()=>Promise<T>){
  const job=(ongoing.get(course)??Promise.resolve()).catch(()=>{}).then(fn);
  ongoing.set(course,job);return job;
}
export async function importStudy(onGuestItemRemoved?:(count:number)=>void):Promise<StudyImportResult>{
  const rows=await store("readonly",s=>s.getAll()) as Entry[];
  const courses=new Set(rows.filter(e=>e.owner===guest).map(e=>e.course));
  let imported=0,rejected=0;
  const errors:string[]=[];
  for(const course of courses){
    try{
      const result=await serialize(course,()=>sync(course,undefined,onGuestItemRemoved));
      if(!result.account&&result.rejected===0){
        errors.push("Sign in again to sync guest study items.");
        continue;
      }
      imported+=result.imported;
      rejected+=result.rejected;
      errors.push(...result.transientErrors);
    }catch(cause){
      errors.push(cause instanceof Error?cause.message:"Guest study items could not be imported.");
    }
  }
  return {imported,rejected,errors:[...new Set(errors)]};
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
