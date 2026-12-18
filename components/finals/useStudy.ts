"use client";
import {useCallback,useEffect,useMemo,useRef,useState} from "react";
import type {StudyItem} from "@/lib/finals/study-items";
import {extractStudyItemsMetrics} from "@/lib/finals/today-study";
import {courseApi} from "@/lib/finals/links";
type Entry={key:string;owner:string;course:string;item:StudyItem;pending:boolean};
export type CourseStudyItem=StudyItem & {course:string};
const key=(owner:string,course:string,id:string)=>JSON.stringify([owner,course,id]);
const guest="guest";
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
const list=(owner:string,course:string):Promise<Entry[]>=>store("readonly",s=>s.index("scope").getAll([owner,course]));
const put=(owner:string,course:string,item:StudyItem,pending:boolean)=>store("readwrite",s=>s.put({key:key(owner,course,item.id),owner,course,item,pending}));
const visible=(entries:Entry[])=>entries.map(e=>e.item).filter(i=>!i.deleted).sort((a,b)=>b.updatedAt-a.updatedAt);
async function sync(course:string,ready?:(account:string,items:StudyItem[])=>void){
  const path=courseApi(course)+"/study";
  let after="",owner="";
  const remote=new Map<string,StudyItem>();
  try {
    do {
      const r=await fetch(path+"?after="+encodeURIComponent(after),{cache:"no-store"});
      if(!r.ok)throw Error("Sync unavailable");
      const page=await r.json() as {account:string|null;items:StudyItem[];next:string};
      if(!page.account){ready?.(guest,visible(await list(guest,course)));return "Saved on this device"}
      if(owner&&owner!==page.account)throw Error("Account changed");
      owner=page.account;
      for(const item of page.items)remote.set(item.id,item);
      after=page.next;
    }while(after);
  } catch (err) {
    if (!owner) {
      const localGuest=await list(guest,course).catch(()=>null);
      if (localGuest) {
        ready?.(guest,visible(localGuest));
        return "Saved on this device";
      }
    }
    throw err;
  }
  const local=await list(owner,course),imports=await list(guest,course);
  const pending=new Map<string,StudyItem>();
  for(const entry of [...local,...imports]){
    const item=entry.item;
    if((remote.get(item.id)?.updatedAt??-1)<item.updatedAt){
      pending.set(item.id,item);remote.set(item.id,item);
    }
  }
  for(const item of remote.values())if(!local.some(e=>e.item.id===item.id&&e.item.updatedAt>=item.updatedAt))
    await put(owner,course,item,pending.has(item.id));
  ready?.(owner,visible(await list(owner,course)));
  for(const item of pending.values()){
    const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({account:owner,items:[item]})});
    if(!r.ok)throw Error("Sync delayed");
  }
  for(const entry of imports)await store("readwrite",s=>{
    const r=s.get(entry.key);r.onsuccess=()=>{if(r.result?.item.updatedAt===entry.item.updatedAt)s.delete(entry.key)};return r;
  });
  return "Synced";
}
const ongoing=new Map<string,Promise<unknown>>();
function serialize<T>(course:string,fn:()=>Promise<T>){
  const job=(ongoing.get(course)??Promise.resolve()).catch(()=>{}).then(fn);
  ongoing.set(course,job);return job;
}
export async function importStudy(){
  const courses=await store("readonly",s=>s.getAll()).then((rows:Entry[])=>new Set(rows.filter(e=>e.owner===guest).map(e=>e.course)));
  for(const course of courses)await serialize(course,()=>sync(course));
}
export async function guestStudyItemsSummary(
  courses: string[],
  now = Date.now(),
): Promise<Record<string, { dueCards: number; examDate?: string }>> {
  if (typeof indexedDB === "undefined") return {};
  const courseSet = new Set(courses);
  const rows = await store("readonly", (s) => s.getAll()) as Entry[];
  const byCourse = new Map<string, StudyItem[]>();
  for (const entry of rows) {
    if (entry.owner !== guest || !courseSet.has(entry.course) || entry.item.deleted) continue;
    const items = byCourse.get(entry.course) ?? [];
    items.push(entry.item);
    byCourse.set(entry.course, items);
  }
  const result: Record<string, { dueCards: number; examDate?: string }> = {};
  for (const [course, items] of byCourse.entries()) {
    result[course] = extractStudyItemsMetrics(items, now);
  }
  return result;
}
export function useStudy(course:string){
  const [items,setItems]=useState<StudyItem[]>([]),[status,setStatus]=useState("Loading…");
  const owner=useRef(""),dirty=useRef(0),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),activeCourse=useRef(course);
  const refresh=useCallback(()=>{
    if(!course)return;
    const targetCourse=course;
    const revision=dirty.current;
    void serialize(targetCourse,()=>sync(targetCourse,(account,values)=>{
      if(activeCourse.current!==targetCourse)return;
      owner.current=account;if(dirty.current===revision)setItems(values);
    })).then(message=>{if(activeCourse.current===targetCourse&&revision===dirty.current)setStatus(message)})
      .catch(()=>{if(activeCourse.current===targetCourse)setStatus(owner.current?"Saved locally · retry when online":"Study storage unavailable. Reload to retry.")});
  },[course]);
  useEffect(()=>{
    activeCourse.current=course;
    clearTimeout(timer.current);
    dirty.current+=1;
    if(!course){return}
    refresh(); window.addEventListener("online",refresh);
    return ()=>{clearTimeout(timer.current);window.removeEventListener("online",refresh)};
  },[course,refresh]);
  function save(item:StudyItem){
    if(!course)return;
    if(!owner.current){setStatus("Still loading. Try again shortly.");return}
    const targetCourse=course;
    const revision=++dirty.current,account=owner.current;
    const next={...item,updatedAt:Math.max(Date.now(),item.updatedAt,(items.find(i=>i.id===item.id)?.updatedAt??0)+1)};
    setItems(prev=>[next,...prev.filter(i=>i.id!==item.id)].filter(i=>!i.deleted));
    setStatus("Saving…");
    void serialize(targetCourse,()=>put(account,targetCourse,next,true)).then(()=>{
      if(activeCourse.current!==targetCourse||dirty.current!==revision)return;
      setStatus("Saved on this device");
      if(account!==guest){clearTimeout(timer.current);timer.current=setTimeout(refresh,450)}
    }).catch(()=>{if(activeCourse.current===targetCourse)setStatus("Could not save. Check device storage.")});
  }
  function remove(id:string){const item=items.find(i=>i.id===id);if(item)save({...item,deleted:true,title:"",body:"",sources:[],href:undefined})}
  return {items,save,remove,status};
}

export function useAllStudy(courses:string[]){
  const courseKey=courses.join(",");
  const courseList=useMemo(()=>courseKey?courseKey.split(","):[],[courseKey]);
  const [byCourse,setByCourse]=useState<Record<string,StudyItem[]>>({});
  const [status,setStatus]=useState("Loading…");
  const owner=useRef("");
  const dirty=useRef<Record<string,number>>({});
  const timers=useRef<Record<string,ReturnType<typeof setTimeout>>>({});
  const mounted=useRef(true);

  const syncOne=useCallback((course:string)=>{
    const revision=dirty.current[course]??0;
    return serialize(course,()=>sync(course,(account,values)=>{
      if(!mounted.current)return;
      owner.current=account;
      if((dirty.current[course]??0)===revision){
        setByCourse(prev=>({...prev,[course]:values}));
      }
    }));
  },[]);

  const refresh=useCallback(()=>{
    if(!courseList.length)return;
    void Promise.allSettled(courseList.map(c=>syncOne(c))).then(results=>{
      if(!mounted.current)return;
      const messages=results.flatMap(r=>r.status==="fulfilled"?[r.value]:[]);
      if(messages.includes("Synced"))setStatus("Synced");
      else if(messages.length>0)setStatus(messages[0]);
      else setStatus(owner.current?"Saved locally · retry when online":"Study storage unavailable. Reload to retry.");
    });
  },[courseList,syncOne]);

  useEffect(()=>{
    mounted.current=true;
    refresh();
    window.addEventListener("online",refresh);
    const activeTimers=timers.current;
    return ()=>{
      mounted.current=false;
      window.removeEventListener("online",refresh);
      for(const t of Object.values(activeTimers))clearTimeout(t);
    };
  },[refresh]);

  const items=useMemo<CourseStudyItem[]>(()=>{
    const all:CourseStudyItem[]=[];
    for(const course of courseList){
      for(const item of byCourse[course]??[]){
        if(!item.deleted)all.push({...item,course});
      }
    }
    return all.sort((a,b)=>b.updatedAt-a.updatedAt);
  },[byCourse,courseList]);

  const save=useCallback((course:string,item:StudyItem)=>{
    if(!owner.current){setStatus("Still loading. Try again shortly.");return}
    const account=owner.current;
    const revision=(dirty.current[course]??0)+1;
    dirty.current[course]=revision;
    const existing=(byCourse[course]??[]).find(i=>i.id===item.id);
    const next:StudyItem={...item,updatedAt:Math.max(Date.now(),(existing?.updatedAt??0)+1)};
    setByCourse(prev=>({
      ...prev,
      [course]:[next,...(prev[course]??[]).filter(i=>i.id!==item.id)].filter(i=>!i.deleted),
    }));
    setStatus("Saving…");
    void serialize(course,()=>put(account,course,next,true)).then(()=>{
      if(!mounted.current||dirty.current[course]!==revision)return;
      setStatus("Saved on this device");
      if(account!==guest){
        clearTimeout(timers.current[course]);
        timers.current[course]=setTimeout(()=>{
          void syncOne(course).then(msg=>{if(mounted.current&&dirty.current[course]===revision)setStatus(msg)})
            .catch(()=>{if(mounted.current)setStatus("Saved locally · retry when online")});
        },450);
      }
    }).catch(()=>{if(mounted.current)setStatus("Could not save. Check device storage.")});
  },[byCourse,syncOne]);

  const remove=useCallback((course:string,id:string)=>{
    const item=(byCourse[course]??[]).find(i=>i.id===id);
    if(item)save(course,{...item,deleted:true,title:"",body:"",sources:[],href:undefined});
  },[byCourse,save]);

  return {items,save,remove,status};
}
