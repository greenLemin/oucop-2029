"use client";
import {useCallback,useEffect,useMemo,useRef,useState} from "react";
import type {StudyItem} from "@/lib/finals/study-items";
import {activeCourses} from "@/lib/finals/course-meta";
import {CONFIDENCE_PREFIX} from "@/lib/finals/review-local";
import {isValidExamDate} from "@/lib/finals/today-study";
import type {CourseStudySummary} from "@/lib/finals/types";
import type {UnifiedFlashcard} from "@/lib/finals/unified-review";
import {courseApi} from "@/lib/finals/links";
import {
  extractAttemptIdFromHref,
  GUEST_MERGE_COMPLETE_EVENT,
  hasPendingGuestAttempts,
  isGuestMergeActive,
  isPermanentHttpStatus,
  markLocalGuestDataPresent,
  PermanentMergeError,
  remapAttemptHref,
  shouldRefreshForGuestMerge,
  toAttemptIdMap,
  TransientMergeError,
} from "@/lib/finals/guest-merge";
import {
  openStudyDb,
  STUDY_GUEST_OWNER,
  STUDY_SCOPE_INDEX,
  STUDY_STORE_NAME,
  type StudyEntry,
} from "@/lib/finals/study-db";
const key=(owner:string,course:string,id:string)=>JSON.stringify([owner,course,id]);
const MAX_STUDY_BATCH_ITEMS=20;
const MAX_STUDY_BATCH_BYTES=500_000;
const EMPTY_ATTEMPT_ID_MAP:ReadonlyMap<string,string>=new Map();
const MAX_SERVER_FUTURE_SKEW_MS=300_000;
const MAX_PLAN_COMPLETED_ITEMS=50;
const textEncoder=new TextEncoder();
const studyPayloadBytes=(account:string,items:StudyItem[])=>textEncoder.encode(JSON.stringify({account,items})).byteLength;

export function hasUploadedConfidence(uploadedIds:readonly string[]):boolean{
  return uploadedIds.some(id=>id.startsWith(CONFIDENCE_PREFIX));
}

export type StudyItemPatch=(current:StudyItem|undefined)=>StudyItem|null;

export function mergeStudyPlan(
  remotePlan:StudyItem,
  localPlan:StudyItem,
  now=Date.now(),
):StudyItem{
  const hasCompleted=Boolean(remotePlan.completed?.length||localPlan.completed?.length);
  const completed=hasCompleted
    ? [...new Set([...(remotePlan.completed??[]),...(localPlan.completed??[])])].slice(0,MAX_PLAN_COMPLETED_ITEMS)
    : (localPlan.completed??remotePlan.completed);
  const maxAllowed=now+MAX_SERVER_FUTURE_SKEW_MS;
  const updatedAt=Math.min(Math.max(now,remotePlan.updatedAt+1),maxAllowed);
  return {
    ...remotePlan,
    id:"study-plan",
    kind:"plan",
    title:localPlan.title||remotePlan.title||"Study plan",
    body:localPlan.body||remotePlan.body||"",
    examDate:localPlan.examDate!==undefined?localPlan.examDate:remotePlan.examDate,
    minutes:localPlan.minutes!==undefined?localPlan.minutes:remotePlan.minutes,
    ...(completed!==undefined?{completed}:{}),
    ...(localPlan.deleted!==undefined?{deleted:localPlan.deleted}:{}),
    updatedAt,
  };
}

export function applyStudyPatchQueue(
  itemsById:ReadonlyMap<string,StudyItem>,
  queuedPatches:ReadonlyMap<string,readonly StudyItemPatch[]>,
):StudyItem[]{
  const results:StudyItem[]=[];
  for(const [id,updaters] of queuedPatches.entries()){
    let current=itemsById.get(id);
    let mutated=false;
    for(const updater of updaters){
      const next=updater(current);
      if(next){
        current=next;
        mutated=true;
      }
    }
    if(mutated&&current)results.push(current);
  }
  return results;
}

async function withStudyDb<T>(fn:(db:IDBDatabase)=>Promise<T>):Promise<T>{
  const db=await openStudyDb();
  try{
    return await fn(db);
  }finally{
    db.close();
  }
}
function storeOn<T>(db:IDBDatabase,mode:IDBTransactionMode,fn:(s:IDBObjectStore)=>IDBRequest<T>):Promise<T>{
  return new Promise<T>((resolve,reject)=>{
    const tx=db.transaction(STUDY_STORE_NAME,mode),r=fn(tx.objectStore(STUDY_STORE_NAME));
    tx.oncomplete=()=>resolve(r.result);
    tx.onerror=()=>reject(tx.error);
    tx.onabort=()=>reject(tx.error);
  });
}
async function store<T>(mode:IDBTransactionMode, fn:(s:IDBObjectStore)=>IDBRequest<T>):Promise<T>{
  return withStudyDb(db=>storeOn(db,mode,fn));
}
function listCourseScopesOn(db:IDBDatabase,owner:string,course:string):Promise<{local:StudyEntry[];imports:StudyEntry[]}>{
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(STUDY_STORE_NAME,"readonly"),scopeIndex=tx.objectStore(STUDY_STORE_NAME).index(STUDY_SCOPE_INDEX);
    let local:StudyEntry[]=[],imports:StudyEntry[]=[];
    const localReq=scopeIndex.getAll([owner,course]);
    localReq.onsuccess=()=>{local=(localReq.result as StudyEntry[]|undefined)??[]};
    const importsReq=scopeIndex.getAll([STUDY_GUEST_OWNER,course]);
    importsReq.onsuccess=()=>{imports=(importsReq.result as StudyEntry[]|undefined)??[]};
    tx.oncomplete=()=>resolve({local,imports});
    tx.onerror=()=>reject(tx.error);
    tx.onabort=()=>reject(tx.error);
  });
}
function putManyOn(db:IDBDatabase,entries:StudyEntry[]):Promise<void>{
  if(!entries.length)return Promise.resolve();
  return new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(STUDY_STORE_NAME,"readwrite"),itemsStore=tx.objectStore(STUDY_STORE_NAME);
    for(const entry of entries)itemsStore.put(entry);
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error);
    tx.onabort=()=>reject(tx.error);
  });
}
function putMany(entries:StudyEntry[]):Promise<void>{
  if(!entries.length)return Promise.resolve();
  return withStudyDb(db=>putManyOn(db,entries));
}
function commitSavedBatchOn(db:IDBDatabase,upserts:StudyEntry[],guestDeletes:StudyEntry[]):Promise<number>{
  if(!upserts.length&&!guestDeletes.length)return Promise.resolve(0);
  return new Promise<number>((resolve,reject)=>{
    const tx=db.transaction(STUDY_STORE_NAME,"readwrite"),itemsStore=tx.objectStore(STUDY_STORE_NAME);
    let deleted=0;
    for(const entry of upserts)itemsStore.put(entry);
    for(const entry of guestDeletes){
      const r=itemsStore.get(entry.key);
      r.onsuccess=()=>{
        const current=r.result as StudyEntry|undefined;
        if(current&&current.item.updatedAt===entry.item.updatedAt){
          itemsStore.delete(entry.key);
          deleted++;
        }
      };
    }
    tx.oncomplete=()=>resolve(deleted);
    tx.onerror=()=>reject(tx.error);
    tx.onabort=()=>reject(tx.error);
  });
}
const listOn=(db:IDBDatabase,owner:string,course:string):Promise<StudyEntry[]>=>storeOn(db,"readonly",s=>s.index(STUDY_SCOPE_INDEX).getAll([owner,course]));
const list=(owner:string,course:string):Promise<StudyEntry[]>=>store("readonly",s=>s.index(STUDY_SCOPE_INDEX).getAll([owner,course]));

export async function readGuestStudySummary(
  courseIds: readonly string[],
  now = Date.now(),
): Promise<Record<string, CourseStudySummary>> {
  if (typeof indexedDB === "undefined" || !courseIds.length) return {};
  const db = await openStudyDb();
  return new Promise<Record<string, CourseStudySummary>>((resolve, reject) => {
    const tx = db.transaction(STUDY_STORE_NAME, "readonly");
    const scopeIndex = tx.objectStore(STUDY_STORE_NAME).index(STUDY_SCOPE_INDEX);
    const summary: Record<string, CourseStudySummary> = {};
    for (const courseId of courseIds) {
      const req = scopeIndex.getAll([STUDY_GUEST_OWNER, courseId]);
      req.onsuccess = () => {
        const entries = (req.result as StudyEntry[] | undefined) ?? [];
        let examDate: string | null = null;
        let minutes: number | null = null;
        let dueCards = 0;
        for (const entry of entries) {
          const item = entry.item;
          if (!item || item.deleted) continue;
          if (item.id === "study-plan" && item.kind === "plan") {
            if (isValidExamDate(item.examDate)) examDate = item.examDate.trim();
            if (typeof item.minutes === "number" && Number.isFinite(item.minutes) && item.minutes > 0) {
              minutes = Math.round(item.minutes);
            }
          } else if (item.kind === "card") {
            if (!item.suspended && (!item.dueAt || item.dueAt <= now)) dueCards++;
          }
        }
        if (examDate !== null || minutes !== null || dueCards > 0) {
          summary[courseId] = { examDate, minutes, dueCards };
        }
      };
    }
    tx.oncomplete = () => { db.close(); resolve(summary); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error); };
  });
}

export async function readMultiCourseGuestItems(
  courseIds: readonly string[],
): Promise<Record<string, StudyItem[]>> {
  if (typeof indexedDB === "undefined" || !courseIds.length) return {};
  const db = await openStudyDb();
  return new Promise<Record<string, StudyItem[]>>((resolve, reject) => {
    const tx = db.transaction(STUDY_STORE_NAME, "readonly");
    const scopeIndex = tx.objectStore(STUDY_STORE_NAME).index(STUDY_SCOPE_INDEX);
    const result: Record<string, StudyItem[]> = {};
    for (const courseId of courseIds) {
      const req = scopeIndex.getAll([STUDY_GUEST_OWNER, courseId]);
      req.onsuccess = () => {
        const entries = (req.result as StudyEntry[] | undefined) ?? [];
        result[courseId] = visible(entries);
      };
    }
    tx.oncomplete = () => { db.close(); resolve(result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error); };
  });
}
const put=(owner:string,course:string,item:StudyItem,pending:boolean)=>{
  if(owner===STUDY_GUEST_OWNER)markLocalGuestDataPresent();
  return store("readwrite",s=>s.put({key:key(owner,course,item.id),owner,course,item,pending}));
};
const visible=(entries:StudyEntry[])=>entries.map(e=>e.item).filter(i=>!i.deleted).sort((a,b)=>b.updatedAt-a.updatedAt);
function canonicalStudyItem(item:StudyItem):string{
  const rest:Record<string,unknown>={...item};
  delete rest.updatedAt;
  return JSON.stringify(rest,(_key,value)=>value&&typeof value==="object"&&!Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)))
    : value);
}

export type StudyImportOptions={
  attemptIdMap?:ReadonlyMap<string,string>|Readonly<Record<string,string>>;
  deferAttemptIds?:ReadonlySet<string>;
  deferGuestImports?:boolean|(()=>Promise<boolean>|boolean);
};

export type StudyImportResult={
  imported:number;
  rejected:number;
  conflicts:number;
  deferred:number;
  errors:string[];
  transientErrors:string[];
  courses:string[];
};

type CourseSyncResult={
  status:string;
  account:string|null;
  imported:number;
  uploaded:number;
  uploadedIds:string[];
  rejected:number;
  conflicts:number;
  deferred:number;
  errors:string[];
  transientErrors:string[];
};

type PendingUpload={id:string;item:StudyItem;fromGuest:boolean;guestEntry:StudyEntry|undefined};

function remapStudyItemHref(item:StudyItem,attemptIdMap:ReadonlyMap<string,string>):StudyItem{
  if(!attemptIdMap.size||!item.href)return item;
  const remapped=remapAttemptHref(item.href,attemptIdMap);
  return remapped===item.href?item:{...item,href:remapped};
}

export async function remapGuestStudyHrefs(
  attemptIdMap:ReadonlyMap<string,string>|Readonly<Record<string,string>>,
):Promise<number>{
  const idMap=toAttemptIdMap(attemptIdMap);
  if(!idMap.size)return 0;
  const db=await openStudyDb();
  return new Promise<number>((resolve,reject)=>{
    const tx=db.transaction(STUDY_STORE_NAME,"readwrite"),itemsStore=tx.objectStore(STUDY_STORE_NAME);
    let updated=0;
    const req=itemsStore.getAll();
    req.onsuccess=()=>{
      const rows=(req.result as StudyEntry[]|undefined)??[];
      for(const entry of rows){
        if(entry.owner!==STUDY_GUEST_OWNER||!entry.item.href)continue;
        const nextHref=remapAttemptHref(entry.item.href,idMap);
        if(nextHref===entry.item.href)continue;
        itemsStore.put({...entry,item:{...entry.item,href:nextHref}});
        updated++;
      }
    };
    req.onerror=()=>reject(req.error);
    tx.oncomplete=()=>{db.close();resolve(updated)};
    tx.onerror=()=>{db.close();reject(tx.error)};
    tx.onabort=()=>{db.close();reject(tx.error)};
  });
}

const interruptedMessage="Guest study sync was interrupted. Remaining items are safe in this browser.";
const conflictMessage=(fromGuest:boolean,guestEntry:StudyEntry|undefined)=>fromGuest||guestEntry
  ? "A guest study item conflicted with a newer saved copy. Its local copy remains in this browser."
  : "A study item conflicted with a newer saved copy. Its local copy remains on this device.";

async function uploadPendingBatches({
  db,
  path,
  owner,
  course,
  pendingList,
  idMap,
  onGuestItemRemoved,
}:{
  db:IDBDatabase;
  path:string;
  owner:string;
  course:string;
  pendingList:PendingUpload[];
  idMap:ReadonlyMap<string,string>;
  onGuestItemRemoved?:(count:number)=>void;
}):Promise<{
  imported:number;
  uploaded:number;
  uploadedIds:string[];
  rejected:number;
  conflicts:number;
  hasFailure:boolean;
  errors:string[];
  transientErrors:string[];
}>{
  let imported=0,uploaded=0,rejected=0,conflicts=0,hasFailure=false;
  const uploadedIds:string[]=[];
  const errors:string[]=[],transientErrors:string[]=[];

  const recordPermanentFailure=(entry:PendingUpload)=>{
    hasFailure=true;
    if(entry.fromGuest||entry.guestEntry)rejected++;
    errors.push(entry.fromGuest||entry.guestEntry
      ? "A guest study item could not be saved. Its local copy remains in this browser."
      : "A study item could not be saved. Its local copy remains on this device.");
  };

  const sendBatch=async(batch:PendingUpload[]):Promise<void>=>{
    if(!batch.length)return;
    const items=batch.map(entry=>entry.item);
    const body=JSON.stringify({account:owner,items});
    if(textEncoder.encode(body).byteLength>MAX_STUDY_BATCH_BYTES){
      if(batch.length>1){
        const mid=Math.floor(batch.length/2);
        await sendBatch(batch.slice(0,mid));
        await sendBatch(batch.slice(mid));
        return;
      }
      recordPermanentFailure(batch[0]!);
      return;
    }
    let r:Response;
    try{
      r=await fetch(path,{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body,
      });
    }catch{
      hasFailure=true;
      transientErrors.push(interruptedMessage);
      return;
    }
    if(r.ok){
      let savedList:unknown[]|undefined;
      try{
        const payload=await r.json() as {saved?:unknown};
        savedList=payload&&typeof payload==="object"&&Array.isArray(payload.saved)?payload.saved:undefined;
      }catch{
        hasFailure=true;
        transientErrors.push("Study sync could not be confirmed. Remaining items are safe in this browser.");
        return;
      }
      if(!savedList||savedList.length!==batch.length){
        hasFailure=true;
        transientErrors.push("Study sync returned an unexpected response. Remaining items are safe in this browser.");
        return;
      }
      const upserts:StudyEntry[]=[];
      const guestDeletes:StudyEntry[]=[];
      const batchUploadedIds:string[]=[];
      let batchImported=0,batchUploaded=0;
      for(let i=0;i<batch.length;i++){
        const entry=batch[i]!;
        const saved=savedList[i];
        if(saved===1){
          upserts.push({key:key(owner,course,entry.item.id),owner,course,item:entry.item,pending:false});
          if(entry.guestEntry&&(entry.fromGuest||canonicalStudyItem(entry.item)===canonicalStudyItem(remapStudyItemHref(entry.guestEntry.item,idMap))))
            guestDeletes.push(entry.guestEntry);
          batchUploaded++;
          batchUploadedIds.push(entry.item.id);
          if(entry.fromGuest)batchImported++;
        }else if(saved===0){
          hasFailure=true;
          if(entry.fromGuest||entry.guestEntry)rejected++;
          conflicts++;
          errors.push(conflictMessage(entry.fromGuest,entry.guestEntry));
        }else{
          hasFailure=true;
          transientErrors.push("Study sync returned an unexpected response. Remaining items are safe in this browser.");
        }
      }
      if(upserts.length||guestDeletes.length){
        const removed=await commitSavedBatchOn(db,upserts,guestDeletes);
        if(removed>0)onGuestItemRemoved?.(removed);
      }
      imported+=batchImported;
      uploaded+=batchUploaded;
      uploadedIds.push(...batchUploadedIds);
    }else if(isPermanentHttpStatus(r.status)){
      if(batch.length>1){
        const mid=Math.floor(batch.length/2);
        await sendBatch(batch.slice(0,mid));
        await sendBatch(batch.slice(mid));
        return;
      }
      recordPermanentFailure(batch[0]!);
    }else{
      hasFailure=true;
      transientErrors.push(interruptedMessage);
    }
  };

  for(let offset=0;offset<pendingList.length;){
    const chunk:PendingUpload[]=[];
    while(offset<pendingList.length&&chunk.length<MAX_STUDY_BATCH_ITEMS){
      const candidate=pendingList[offset]!;
      const nextItems=[...chunk.map(entry=>entry.item),candidate.item];
      if(studyPayloadBytes(owner,nextItems)>MAX_STUDY_BATCH_BYTES){
        if(chunk.length===0){
          chunk.push(candidate);
          offset++;
        }
        break;
      }
      chunk.push(candidate);
      offset++;
    }
    if(chunk.length)await sendBatch(chunk);
  }

  return {imported,uploaded,uploadedIds,rejected,conflicts,hasFailure,errors,transientErrors};
}

async function sync(
  course:string,
  ready?:(account:string,items:StudyItem[])=>void,
  onGuestItemRemoved?:(count:number)=>void,
  options?:StudyImportOptions,
):Promise<CourseSyncResult>{
  const path=courseApi(course)+"/study";
  let after="",owner="";
  const remote=new Map<string,StudyItem>();
  do {
    let r:Response;
    try{
      r=await fetch(path+"?after="+encodeURIComponent(after),{cache:"no-store"});
    }catch{
      throw new TransientMergeError(interruptedMessage);
    }
    if(r.status===404){
      const guestEntries=await list(STUDY_GUEST_OWNER,course);
      if(!ready)return {status:"Sync delayed",account:null,imported:0,uploaded:0,uploadedIds:[],rejected:guestEntries.length,conflicts:0,deferred:0,errors:[],transientErrors:[]};
      throw new PermanentMergeError("Study sync is unavailable for this course.",404);
    }
    if(!r.ok){
      if(isPermanentHttpStatus(r.status))throw new PermanentMergeError("Study sync could not be completed for this course.",r.status);
      throw new TransientMergeError(interruptedMessage,r.status);
    }
    let page:{account?:unknown;items?:unknown;next?:unknown};
    try{
      page=await r.json() as typeof page;
    }catch{
      throw new TransientMergeError("Study sync could not be confirmed. Remaining items are safe in this browser.");
    }
    if(!page||typeof page!=="object"||(page.account!==null&&typeof page.account!=="string")||!Array.isArray(page.items)){
      throw new TransientMergeError("Study sync could not be confirmed. Remaining items are safe in this browser.");
    }
    if(!page.account){
      if(ready)ready(STUDY_GUEST_OWNER,visible(await list(STUDY_GUEST_OWNER,course)));
      return {status:"Saved on this device",account:null,imported:0,uploaded:0,uploadedIds:[],rejected:0,conflicts:0,deferred:0,errors:[],transientErrors:[]};
    }
    if(owner&&owner!==page.account)throw new PermanentMergeError("Account changed.");
    owner=page.account;
    for(const item of page.items as StudyItem[])remote.set(item.id,item);
    after=typeof page.next==="string"?page.next:"";
  }while(after);

  return withStudyDb(async(db)=>{
    const {local,imports}=await listCourseScopesOn(db,owner,course);
    const idMap=toAttemptIdMap(options?.attemptIdMap);
    const deferAttemptIds=options?.deferAttemptIds;
    const guestById=new Map<string,StudyEntry>();

    const localById=new Map<string,StudyEntry>();
    for(const entry of local)localById.set(entry.item.id,entry);

    let rejected=0,conflicts=0,deferred=0,hasFailure=false;
    const errors:string[]=[],transientErrors:string[]=[];
    const remoteUpserts:StudyEntry[]=[];
    const pending=new Map<string,{item:StudyItem;fromGuest:boolean}>();
    for(const item of remote.values()){
      const localEntry=localById.get(item.id);
      if(!localEntry){
        remoteUpserts.push({key:key(owner,course,item.id),owner,course,item,pending:false});
        continue;
      }
      if(!localEntry.pending){
        if(localEntry.item.updatedAt<item.updatedAt){
          remoteUpserts.push({key:key(owner,course,item.id),owner,course,item,pending:false});
        }
        continue;
      }
      if(localEntry.item.updatedAt>item.updatedAt){
        continue;
      }
      if(canonicalStudyItem(localEntry.item)===canonicalStudyItem(item)){
        remoteUpserts.push({key:key(owner,course,item.id),owner,course,item,pending:false});
        continue;
      }
      if(localEntry.item.updatedAt===item.updatedAt){
        // Preserve equal-timestamp tie behavior (local pending stays pending without upload).
        continue;
      }
      // localEntry.pending && item.updatedAt > localEntry.item.updatedAt && content differs
      if(localEntry.item.id==="study-plan"&&localEntry.item.kind==="plan"&&item.kind==="plan"){
        const merged=mergeStudyPlan(item,localEntry.item);
        if(canonicalStudyItem(merged)===canonicalStudyItem(item)){
          remoteUpserts.push({key:key(owner,course,item.id),owner,course,item,pending:false});
        }else{
          remoteUpserts.push({key:key(owner,course,item.id),owner,course,item:merged,pending:true});
          pending.set(item.id,{item:merged,fromGuest:false});
        }
      }else{
        hasFailure=true;
        conflicts++;
        errors.push(conflictMessage(false,undefined));
      }
    }
    if(remoteUpserts.length)await putManyOn(db,remoteUpserts);
    if(ready)ready(owner,visible(await listOn(db,owner,course)));

    for(const entry of local){
      if((remote.get(entry.item.id)?.updatedAt??-1)<entry.item.updatedAt){
        pending.set(entry.item.id,{item:entry.item,fromGuest:false});
      }
    }
    const duplicateGuestEntries:StudyEntry[]=[];
    let skipGuestImports=false;
    if(imports.length>0&&options?.deferGuestImports){
      skipGuestImports=typeof options.deferGuestImports==="function"
        ? await options.deferGuestImports()
        : options.deferGuestImports;
    }
    if(skipGuestImports){
      deferred+=imports.length;
    }else{
      for(const entry of imports){
        const referencedAttemptId=extractAttemptIdFromHref(entry.item.href);
        if(referencedAttemptId&&deferAttemptIds?.has(referencedAttemptId)){
          deferred++;
          continue;
        }
        guestById.set(entry.item.id,entry);
        const guestItem=remapStudyItemHref(entry.item,idMap);
        const remoteItem=remote.get(entry.item.id);
        const remoteUpdatedAt=remoteItem?.updatedAt??-1;
        const localPendingItem=pending.get(entry.item.id)?.item;
        const localPendingUpdatedAt=localPendingItem?.updatedAt??-1;
        if(guestItem.updatedAt>Math.max(remoteUpdatedAt,localPendingUpdatedAt)){
          pending.set(entry.item.id,{item:guestItem,fromGuest:true});
        }else{
          const winner=localPendingItem&&localPendingUpdatedAt>remoteUpdatedAt?localPendingItem:remoteItem;
          if(winner){
            if(canonicalStudyItem(winner)===canonicalStudyItem(guestItem)){
              duplicateGuestEntries.push(entry);
            }else{
              hasFailure=true;
              rejected++;
              conflicts++;
              errors.push(conflictMessage(true,entry));
            }
          }
        }
      }
    }
    if(duplicateGuestEntries.length){
      const removed=await commitSavedBatchOn(db,[],duplicateGuestEntries);
      if(removed>0)onGuestItemRemoved?.(removed);
    }

    const pendingList:PendingUpload[]=[...pending.entries()].map(([id,{item,fromGuest}])=>({
      id,
      item,
      fromGuest,
      guestEntry:guestById.get(id),
    }));

    const batchResult=await uploadPendingBatches({
      db,
      path,
      owner,
      course,
      pendingList,
      idMap,
      onGuestItemRemoved,
    });

    const imported=batchResult.imported;
    const uploaded=batchResult.uploaded;
    rejected+=batchResult.rejected;
    conflicts+=batchResult.conflicts;
    hasFailure=hasFailure||batchResult.hasFailure;
    errors.push(...batchResult.errors);
    transientErrors.push(...batchResult.transientErrors);

    if(imported>0&&ready){
      ready(owner,visible(await listOn(db,owner,course)));
    }

    return {
      status:hasFailure?"Saved locally · retry when online":"Synced",
      account:owner,
      imported,
      uploaded,
      uploadedIds:batchResult.uploadedIds,
      rejected,
      conflicts,
      deferred,
      errors:[...new Set(errors)],
      transientErrors:[...new Set(transientErrors)],
    };
  });
}

async function pushPending(
  course:string,
  expectedOwner:string,
  ready?:(account:string,items:StudyItem[])=>void,
  onGuestItemRemoved?:(count:number)=>void,
  options?:StudyImportOptions,
):Promise<CourseSyncResult>{
  if(!expectedOwner||expectedOwner===STUDY_GUEST_OWNER){
    return {status:"Saved on this device",account:null,imported:0,uploaded:0,uploadedIds:[],rejected:0,conflicts:0,deferred:0,errors:[],transientErrors:[]};
  }
  const path=courseApi(course)+"/study";
  const pushResult=await withStudyDb(async(db)=>{
    const local=await listOn(db,expectedOwner,course);
    const pendingList:PendingUpload[]=local
      .filter(entry=>entry.pending)
      .map(entry=>({
        id:entry.item.id,
        item:entry.item,
        fromGuest:false,
        guestEntry:undefined,
      }));
    if(!pendingList.length){
      return {imported:0,uploaded:0,uploadedIds:[],rejected:0,conflicts:0,hasFailure:false,errors:[],transientErrors:[]};
    }
    return uploadPendingBatches({
      db,
      path,
      owner:expectedOwner,
      course,
      pendingList,
      idMap:EMPTY_ATTEMPT_ID_MAP,
      onGuestItemRemoved,
    });
  });

  if(pushResult.conflicts>0){
    const fallback=await sync(course,ready,onGuestItemRemoved,options);
    return {
      status:fallback.status,
      account:fallback.account,
      imported:fallback.imported,
      uploaded:pushResult.uploaded+fallback.uploaded,
      uploadedIds:[...pushResult.uploadedIds,...fallback.uploadedIds],
      rejected:fallback.rejected,
      conflicts:fallback.conflicts,
      deferred:fallback.deferred,
      errors:fallback.errors,
      transientErrors:[...new Set([...pushResult.transientErrors,...fallback.transientErrors])],
    };
  }

  return {
    status:pushResult.hasFailure?"Saved locally · retry when online":"Synced",
    account:expectedOwner,
    imported:0,
    uploaded:pushResult.uploaded,
    uploadedIds:pushResult.uploadedIds,
    rejected:pushResult.rejected,
    conflicts:0,
    deferred:0,
    errors:[...new Set(pushResult.errors)],
    transientErrors:[...new Set(pushResult.transientErrors)],
  };
}
const ongoing=new Map<string,Promise<unknown>>();
function serialize<T>(course:string,fn:()=>Promise<T>){
  const job=(ongoing.get(course)??Promise.resolve()).catch(()=>{}).then(fn);
  ongoing.set(course,job);return job;
}
export function syncStudyCourse(course:string,onGuestItemRemoved?:(count:number)=>void,options?:StudyImportOptions):Promise<CourseSyncResult>{
  return serialize(course,()=>sync(course,undefined,onGuestItemRemoved,options));
}
export function pushPendingStudyCourse(course:string,owner:string,onGuestItemRemoved?:(count:number)=>void,options?:StudyImportOptions):Promise<CourseSyncResult>{
  return serialize(course,()=>pushPending(course,owner,undefined,onGuestItemRemoved,options));
}
export async function importStudy(onGuestItemRemoved?:(count:number)=>void,options?:StudyImportOptions):Promise<StudyImportResult>{
  const rows=await store("readonly",s=>s.getAll()) as StudyEntry[];
  const courses=[...new Set(rows.filter(e=>e.owner===STUDY_GUEST_OWNER).map(e=>e.course))];
  let imported=0,rejected=0,conflicts=0,deferred=0;
  const errors:string[]=[],transientErrors:string[]=[];
  const importedCourses=new Set<string>();
  await Promise.all(courses.map(async(course)=>{
    try{
      const result=await serialize(course,()=>sync(course,undefined,onGuestItemRemoved,options));
      if(!result.account&&result.rejected===0){
        errors.push("Sign in again to sync guest study items.");
        return;
      }
      imported+=result.imported;
      if(result.imported>0)importedCourses.add(course);
      rejected+=result.rejected;
      conflicts+=result.conflicts;
      deferred+=result.deferred;
      errors.push(...result.errors);
      transientErrors.push(...result.transientErrors);
    }catch(cause){
      const message=cause instanceof Error?cause.message:"Guest study items could not be imported.";
      if(cause instanceof PermanentMergeError)errors.push(message);
      else transientErrors.push(message);
    }
  }));
  return {
    imported,
    rejected,
    conflicts,
    deferred,
    errors:[...new Set(errors)],
    transientErrors:[...new Set(transientErrors)],
    courses:[...importedCourses],
  };
}
export const STUDY_AUTH_OUTAGE_STATUS="Account verification unavailable. Retry to sync.";

const RETRYABLE_STUDY_ERROR_STATUSES=new Set([
  "Study storage unavailable. Reload to retry.",
  "Saved locally · retry when online",
  "Could not save. Check device storage.",
  "Sync delayed",
  STUDY_AUTH_OUTAGE_STATUS,
]);

export function isStudyRetryableError(status:string):boolean{
  return RETRYABLE_STUDY_ERROR_STATUSES.has(status.trim());
}

export function studySyncErrorStatus(ownerId:string,cause:unknown):string{
  if(ownerId)return "Saved locally · retry when online";
  if(cause instanceof TransientMergeError&&cause.status===503)return STUDY_AUTH_OUTAGE_STATUS;
  return "Study storage unavailable. Reload to retry.";
}

export const STUDY_ITEMS_UPDATED_EVENT = "oucop:study-items-updated";
let nextStudyInstanceId = 1;

export function useStudy(course:string){
  const [items,setItems]=useState<StudyItem[]>([]),[status,setStatus]=useState("Loading…"),[ready,setReady]=useState(false),[syncRevision,setSyncRevision]=useState(0);
  const itemsById=useMemo(()=>new Map(items.map(i=>[i.id,i])),[items]);
  const retryableError=isStudyRetryableError(status);
  const owner=useRef(""),dirty=useRef(0),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const instanceIdRef=useRef<number>(0);
  const queued=useRef(new Map<string,StudyItemPatch[]>());
  const itemsByIdRef=useRef(itemsById);
  const saveRef=useRef<(item:StudyItem)=>boolean>(()=>false);
  const saveManyRef=useRef<(batch:StudyItem[])=>boolean>(()=>false);
  const refresh=useCallback(()=>{
    if(!course)return;
    clearTimeout(timer.current);
    timer.current=undefined;
    const revision=dirty.current;
    void serialize(course,()=>sync(course,(account,values)=>{
      owner.current=account;setReady(true);
      if(dirty.current===revision)setItems(values);
    },undefined,{
      deferGuestImports:()=>isGuestMergeActive()||hasPendingGuestAttempts(),
    })).then(result=>{
      if(hasUploadedConfidence(result.uploadedIds))setSyncRevision(count=>count+1);
      if(revision===dirty.current)setStatus(result.status);
    }).catch((cause:unknown)=>setStatus(studySyncErrorStatus(owner.current,cause)));
  },[course]);
  const push=useCallback(()=>{
    timer.current=undefined;
    const account=owner.current;
    if(!course||!account||account===STUDY_GUEST_OWNER)return;
    const revision=dirty.current;
    void serialize(course,()=>pushPending(course,account,(syncedAccount,values)=>{
      owner.current=syncedAccount;setReady(true);
      if(dirty.current===revision)setItems(values);
    },undefined,{
      deferGuestImports:()=>isGuestMergeActive()||hasPendingGuestAttempts(),
    })).then(result=>{
      if(hasUploadedConfidence(result.uploadedIds))setSyncRevision(count=>count+1);
      if(revision===dirty.current)setStatus(result.status);
    }).catch((cause:unknown)=>setStatus(studySyncErrorStatus(owner.current,cause)));
  },[course]);
  useEffect(()=>{
    if(!instanceIdRef.current)instanceIdRef.current=nextStudyInstanceId++;
    const onGuestMerge=(event:Event)=>{
      if(shouldRefreshForGuestMerge(event,course,["study"]))refresh();
    };
    const onStudyItemsUpdated=(event:Event)=>{
      if(!course)return;
      const detail=(event as CustomEvent<{course?:string;sourceId?:number;account?:string}>).detail;
      if(!detail||detail.course!==course||detail.sourceId===instanceIdRef.current)return;
      const account=detail.account||owner.current;
      if(!account){
        refresh();
        return;
      }
      const revision=dirty.current;
      void serialize(course,()=>list(account,course)).then(entries=>{
        owner.current=account;
        setReady(true);
        if(dirty.current===revision)setItems(visible(entries));
      }).catch(()=>{});
    };
    refresh();
    window.addEventListener("online",refresh);
    window.addEventListener(GUEST_MERGE_COMPLETE_EVENT,onGuestMerge);
    window.addEventListener(STUDY_ITEMS_UPDATED_EVENT,onStudyItemsUpdated);
    return ()=>{
      clearTimeout(timer.current);
      timer.current=undefined;
      window.removeEventListener("online",refresh);
      window.removeEventListener(GUEST_MERGE_COMPLETE_EVENT,onGuestMerge);
      window.removeEventListener(STUDY_ITEMS_UPDATED_EVENT,onStudyItemsUpdated);
    };
  },[course,refresh]);
  const retry=useCallback(()=>{
    if(!course)return;
    setStatus("Loading…");
    refresh();
  },[course,refresh]);
  function save(item:StudyItem):boolean{
    if(!owner.current){
      queued.current.set(item.id,[()=>item]);
      setStatus("Still loading. Your changes will save when ready.");
      return false;
    }
    queued.current.delete(item.id);
    const revision=++dirty.current,account=owner.current;
    const next={...item,updatedAt:Math.max(Date.now(),(itemsByIdRef.current.get(item.id)?.updatedAt??0)+1)};
    setItems(prev=>[next,...prev.filter(i=>i.id!==item.id)].filter(i=>!i.deleted));
    setStatus("Saving…");
    void serialize(course,()=>put(account,course,next,true)).then(()=>{
      if(typeof window!=="undefined"){
        window.dispatchEvent(new CustomEvent(STUDY_ITEMS_UPDATED_EVENT,{
          detail:{course,sourceId:instanceIdRef.current,account},
        }));
      }
      if(dirty.current!==revision)return;
      setStatus("Saved on this device");
      if(account!==STUDY_GUEST_OWNER){clearTimeout(timer.current);timer.current=setTimeout(push,450)}
    }).catch(()=>setStatus("Could not save. Check device storage."));
    return true;
  }
  function saveMany(batch:StudyItem[]):boolean{
    if(!batch.length)return true;
    if(!owner.current){
      for(const item of batch)queued.current.set(item.id,[()=>item]);
      setStatus("Still loading. Your changes will save when ready.");
      return false;
    }
    const revision=++dirty.current,account=owner.current,now=Date.now();
    const deduped=new Map<string,StudyItem>();
    for(const item of batch){
      queued.current.delete(item.id);
      const prevUpdatedAt=deduped.get(item.id)?.updatedAt??itemsByIdRef.current.get(item.id)?.updatedAt??0;
      deduped.set(item.id,{...item,updatedAt:Math.max(now,prevUpdatedAt+1)});
    }
    const nextItems=[...deduped.values()];
    setItems(prev=>[...nextItems,...prev.filter(i=>!deduped.has(i.id))].filter(i=>!i.deleted));
    setStatus("Saving…");
    if(account===STUDY_GUEST_OWNER)markLocalGuestDataPresent();
    const entries:StudyEntry[]=nextItems.map(item=>({
      key:key(account,course,item.id),
      owner:account,
      course,
      item,
      pending:true,
    }));
    void serialize(course,()=>putMany(entries)).then(()=>{
      if(typeof window!=="undefined"){
        window.dispatchEvent(new CustomEvent(STUDY_ITEMS_UPDATED_EVENT,{
          detail:{course,sourceId:instanceIdRef.current,account},
        }));
      }
      if(dirty.current!==revision)return;
      setStatus("Saved on this device");
      if(account!==STUDY_GUEST_OWNER){clearTimeout(timer.current);timer.current=setTimeout(push,450)}
    }).catch(()=>setStatus("Could not save. Check device storage."));
    return true;
  }
  function patch(id:string,updater:StudyItemPatch):boolean{
    if(!owner.current){
      const existing=queued.current.get(id)??[];
      existing.push(updater);
      queued.current.set(id,existing);
      setStatus("Still loading. Your changes will save when ready.");
      return false;
    }
    const next=updater(itemsByIdRef.current.get(id));
    if(!next)return false;
    return save(next);
  }
  useEffect(()=>{
    itemsByIdRef.current=itemsById;
    saveRef.current=save;
    saveManyRef.current=saveMany;
  });
  useEffect(()=>{
    if(!ready)return;
    if(!queued.current.size)return;
    const snapshot=new Map(queued.current);
    queued.current.clear();
    const replayed=applyStudyPatchQueue(itemsByIdRef.current,snapshot);
    if(replayed.length===1)saveRef.current(replayed[0]!);
    else if(replayed.length>1)saveManyRef.current(replayed);
  },[ready]);
  function remove(id:string):boolean{
    if(!owner.current){
      setStatus("Still loading. Your changes will save when ready.");
      return false;
    }
    const item=itemsById.get(id);
    if(!item)return false;
    return save({...item,deleted:true,title:"",body:"",sources:[],href:undefined,occlusion:undefined});
  }
  return {items,itemsById,save,saveMany,patch,remove,status,ready,retryableError,retry,syncRevision};
}

const DEFAULT_ACTIVE_COURSE_IDS: readonly string[] = activeCourses.map((course) => course.id);

export type UnifiedCardsState = {
  cards: UnifiedFlashcard[];
  examDatesByCourse: Record<string, string | null>;
  saveCard: (course: string, item: StudyItem) => boolean;
  status: string;
  ready: boolean;
  retryableError: boolean;
  retry: () => void;
};

export function useUnifiedCards(
  courseIds: readonly string[] = DEFAULT_ACTIVE_COURSE_IDS,
  options?: { signedIn?: boolean },
): UnifiedCardsState {
  const signedIn = options?.signedIn;
  const courseListKey = courseIds.join("\0");
  const stableCourseIds = useMemo(
    () => (courseListKey ? courseListKey.split("\0") : []),
    [courseListKey],
  );
  const [itemsByCourse, setItemsByCourse] = useState<Record<string, StudyItem[]>>({});
  const [status, setStatus] = useState("Loading…");
  const [ready, setReady] = useState(false);

  const ownerRef = useRef("");
  const dirtyByCourseRef = useRef(new Map<string, number>());
  const timersByCourseRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const itemsByCourseRef = useRef(itemsByCourse);
  const mountedRef = useRef(true);

  useEffect(() => {
    itemsByCourseRef.current = itemsByCourse;
  });

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersByCourseRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const syncOneCourse = useCallback((course: string) => {
    const revision = dirtyByCourseRef.current.get(course) ?? 0;
    return serialize(course, () =>
      sync(course, (account, values) => {
        if (!mountedRef.current) return;
        ownerRef.current = account;
        if ((dirtyByCourseRef.current.get(course) ?? 0) === revision) {
          setItemsByCourse((prev) => ({ ...prev, [course]: values }));
        }
      }, undefined, {
        deferGuestImports: () => isGuestMergeActive() || hasPendingGuestAttempts(),
      }),
    );
  }, []);

  const refresh = useCallback(() => {
    if (!stableCourseIds.length) {
      void Promise.resolve().then(() => {
        if (!mountedRef.current) return;
        setReady(true);
        setStatus(signedIn === false ? "Saved on this device" : "Synced");
      });
      return;
    }

    if (signedIn === false) {
      const revisions = new Map(
        stableCourseIds.map((course) => [course, dirtyByCourseRef.current.get(course) ?? 0]),
      );
      void readMultiCourseGuestItems(stableCourseIds)
        .then((loaded) => {
          if (!mountedRef.current) return;
          ownerRef.current = STUDY_GUEST_OWNER;
          setItemsByCourse((prev) => {
            const next: Record<string, StudyItem[]> = { ...prev };
            for (const course of stableCourseIds) {
              if ((dirtyByCourseRef.current.get(course) ?? 0) === (revisions.get(course) ?? 0)) {
                next[course] = loaded[course] ?? [];
              }
            }
            return next;
          });
          setReady(true);
          setStatus("Saved on this device");
        })
        .catch(() => {
          if (!mountedRef.current) return;
          setStatus(
            ownerRef.current
              ? "Saved locally · retry when online"
              : "Study storage unavailable. Reload to retry.",
          );
        });
      return;
    }

    void Promise.allSettled(stableCourseIds.map((course) => syncOneCourse(course))).then(
      (results) => {
        if (!mountedRef.current) return;
        let succeeded = 0;
        let hadRetryable = false;
        let allGuest = true;
        for (const result of results) {
          if (result.status === "fulfilled") {
            succeeded++;
            if (result.value.account) allGuest = false;
            if (result.value.status === "Saved locally · retry when online" || result.value.status === "Sync delayed") {
              hadRetryable = true;
            }
          } else {
            hadRetryable = true;
          }
        }
        if (succeeded > 0) {
          setReady(true);
        }
        if (hadRetryable) {
          setStatus(
            ownerRef.current
              ? "Saved locally · retry when online"
              : "Study storage unavailable. Reload to retry.",
          );
        } else {
          setStatus(allGuest ? "Saved on this device" : "Synced");
        }
      },
    );
  }, [signedIn, stableCourseIds, syncOneCourse]);

  useEffect(() => {
    const onGuestMerge = (event: Event) => {
      if (stableCourseIds.some((course) => shouldRefreshForGuestMerge(event, course, ["study"]))) {
        refresh();
      }
    };
    refresh();
    window.addEventListener("online", refresh);
    window.addEventListener(GUEST_MERGE_COMPLETE_EVENT, onGuestMerge);
    return () => {
      window.removeEventListener("online", refresh);
      window.removeEventListener(GUEST_MERGE_COMPLETE_EVENT, onGuestMerge);
    };
  }, [refresh, stableCourseIds]);

  const retry = useCallback(() => {
    setStatus("Loading…");
    refresh();
  }, [refresh]);

  const saveCard = useCallback(
    (course: string, item: StudyItem): boolean => {
      if (!ownerRef.current || !course) return false;
      const account = ownerRef.current;
      const revision = (dirtyByCourseRef.current.get(course) ?? 0) + 1;
      dirtyByCourseRef.current.set(course, revision);
      const existing = (itemsByCourseRef.current[course] ?? []).find((entry) => entry.id === item.id);
      const next: StudyItem = {
        ...item,
        updatedAt: Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1),
      };
      setItemsByCourse((prev) => ({
        ...prev,
        [course]: [next, ...(prev[course] ?? []).filter((entry) => entry.id !== item.id)].filter(
          (entry) => !entry.deleted,
        ),
      }));
      setStatus("Saving…");
      void serialize(course, () => put(account, course, next, true))
        .then(() => {
          if (!mountedRef.current) return;
          if (dirtyByCourseRef.current.get(course) !== revision) return;
          setStatus("Saved on this device");
          if (account !== STUDY_GUEST_OWNER) {
            const existingTimer = timersByCourseRef.current.get(course);
            if (existingTimer) clearTimeout(existingTimer);
            const timer = setTimeout(() => {
              timersByCourseRef.current.delete(course);
              void syncOneCourse(course)
                .then((result) => {
                  if (!mountedRef.current) return;
                  if (dirtyByCourseRef.current.get(course) === revision) {
                    setStatus(result.status);
                  }
                })
                .catch(() => {
                  if (!mountedRef.current) return;
                  setStatus("Saved locally · retry when online");
                });
            }, 450);
            timersByCourseRef.current.set(course, timer);
          }
        })
        .catch(() => {
          if (!mountedRef.current) return;
          setStatus("Could not save. Check device storage.");
        });
      return true;
    },
    [syncOneCourse],
  );

  const cards = useMemo<UnifiedFlashcard[]>(() => {
    const all: UnifiedFlashcard[] = [];
    for (const course of stableCourseIds) {
      const courseItems = itemsByCourse[course] ?? [];
      for (const item of courseItems) {
        if (item.kind === "card" && !item.deleted) {
          all.push({ course, item });
        }
      }
    }
    return all;
  }, [itemsByCourse, stableCourseIds]);

  const examDatesByCourse = useMemo<Record<string, string | null>>(() => {
    const dates: Record<string, string | null> = {};
    for (const course of stableCourseIds) {
      const plan = (itemsByCourse[course] ?? []).find(
        (item) => item.id === "study-plan" && item.kind === "plan" && !item.deleted,
      );
      dates[course] = plan && isValidExamDate(plan.examDate) ? plan.examDate.trim() : null;
    }
    return dates;
  }, [itemsByCourse, stableCourseIds]);

  const retryableError = isStudyRetryableError(status);

  return {
    cards,
    examDatesByCourse,
    saveCard,
    status,
    ready,
    retryableError,
    retry,
  };
}
