"use client";

import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { useAnnounce } from "@/components/a11y/LiveAnnouncer";
import {modes, type Preferences} from "@/lib/chat/study";
import { safeStudyLink } from "@/lib/finals/study-items";
import { remarkCitationLinks } from "./citations";
import type {CitationItem} from "./citations";
import type {Message} from "./types";
import type {useStudy} from "../finals/useStudy";
import {shouldInterceptCitationClick} from "./InlineCitationChip";
import styles from "./StudyOptions.module.css";

export function ChatMarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const isCitation =
    href && /^\/(?:api\/(?:finals|chat)\/|chat\/source\/)/.test(href);
  return (
    <a
      href={href}
      className={isCitation ? "chat-inline-cite" : undefined}
      target={
        isCitation || /\.pdf(?:[?#]|$)/i.test(href ?? "")
          ? "_blank"
          : undefined
      }
      rel="noreferrer"
    >
      {children}
    </a>
  );
}

export function StudyOptions({value,set,ocr,setOcr,busy,allowOcr=true}:{value:Preferences;set:(value:Preferences)=>void;ocr:boolean;setOcr:(v:boolean)=>void;busy:boolean;allowOcr?:boolean}) {
  const practice=value.mode==="quiz"||value.mode==="cards";
  return <div className={styles.tools} role="group" aria-label="Study settings">
    <select aria-label="Study mode" disabled={busy} value={value.mode} onChange={e=>set({...value,mode:e.target.value as Preferences["mode"]})}>
      {Object.entries(modes).map(([key,label])=><option key={key} value={key}>{label}</option>)}
    </select>
    {practice?<><select disabled={busy} aria-label="Number of items" value={value.count} onChange={e=>set({...value,count:Number(e.target.value)})}>
      {[1,3,5,8,10,12].map(n=><option key={n} value={n}>{n} {value.mode==="quiz"?"Q":n===1?"card":"cards"}</option>)}
    </select><select disabled={busy} aria-label="Difficulty" value={value.difficulty} onChange={e=>set({...value,difficulty:e.target.value as Preferences["difficulty"]})}><option value="foundational">Foundational</option><option value="exam">Exam level</option><option value="challenge">Challenge</option></select></>:<select aria-label="Answer length" disabled={busy} value={value.depth} onChange={e=>set({...value,depth:e.target.value as Preferences["depth"]})}><option value="brief">Brief</option><option value="standard">Standard</option><option value="detailed">Detailed</option></select>}
    {allowOcr && <label title="Read scanned pages on this device when attaching a PDF"><input type="checkbox" checked={ocr} disabled={busy} onChange={e=>setOcr(e.target.checked)}/> Scan PDFs</label>}
  </div>
}
export type Library=ReturnType<typeof useStudy> & {
  href:string;
  review:string;
  course?:string;
  onCourseChange?:(course:string)=>void;
  courses?:{id:string;title:string}[];
};
export const cardLines=(m:Message)=>m.text.split("\n").flatMap(line=>{
  const match=/^(?:[-*•]|\d+[.)])?\s*(.{2,500}?)\s*::\s*(.{1,1500})$/.exec(line);
  return match?[{title:match[1],body:match[2]}]:[];
});
export function SaveResponse({m,library,follow,onOpenCitation}:{m:Message;library?:Library;follow:(prompt:string)=>void;onOpenCitation?:(citation:CitationItem)=>void}){
  const announce = useAnnounce();
  const prevStatus = useRef(library?.status);
  useEffect(() => {
    const status = library?.status;
    if (prevStatus.current === status) return;
    prevStatus.current = status;
    if (status && status !== "Loading…") announce(status, "polite");
  }, [library?.status, announce]);
  const cards=cardLines(m);
  const id="answer-"+m.id;
  const saved=library?.items.some(i=>i.id===id)||(cards.length>0&&cards.every(c=>library?.items.some(i=>i.kind==="card"&&i.title.trim().toLowerCase()===c.title.trim().toLowerCase())));
  const rawSources=m.quiz?.attempt?.results.flatMap(({source})=>source?[{label:source.label,href:source.href}]:[])??m.citations?.map(({label,href})=>({label,href}));
  const sources=rawSources?.filter(s=>safeStudyLink(s.href)).slice(0,25);
  const safeHref=library&&safeStudyLink(library.href)?library.href:undefined;
  const body=m.quiz?m.quiz.questions.map((q,i)=>{
    const result=m.quiz?.attempt?.results.find(r=>r.id===q.id);
    return [String(i+1)+". "+q.prompt,...q.choices,result?"Correct answer: "+q.choices[result.answer]+" — "+result.rationale:""].join("\n");
  }).join("\n\n"):m.text;
  const savedLabel=library?.review==="/notebooks"?"Saved in Study Notebook":"Saved in Review";
  return <section className={styles.saved}>
    {cards.map((c,i)=><details key={i}>
      <summary>
        <ReactMarkdown
          remarkPlugins={[remarkMath]}
          rehypePlugins={[rehypeKatex]}
          components={{ p: ({ children }) => <>{children}</> }}
        >
          {c.title}
        </ReactMarkdown>
      </summary>
      <div className="chat-markdown">
        <ReactMarkdown
          remarkPlugins={[
            remarkGfm,
            remarkMath,
            [remarkCitationLinks, m.citations ?? []],
          ]}
          rehypePlugins={[rehypeKatex]}
          components={{
            a: ChatMarkdownLink,
          }}
        >
          {c.body}
        </ReactMarkdown>
      </div>
    </details>)}
    <div>
      {library&&library.courses&&library.onCourseChange&&(
        <select
          aria-label="Save to course"
          value={library.course??"general"}
          onChange={e=>library.onCourseChange?.(e.target.value)}
        >
          {library.courses.map(c=><option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
      )}
      {library&&(saved?<a href={library.review}>{savedLabel}</a>:cards.length?<button onClick={()=>{
      const seen=new Set(library.items.filter(i=>i.kind==="card").map(i=>i.title.trim().toLowerCase()));
      cards.forEach((c,i)=>{const key=c.title.trim().toLowerCase();if(!seen.has(key)){
        const cardSources=m.citations?.filter(s=>c.body.includes("["+s.id+"]")&&safeStudyLink(s.href)).map(({label,href})=>({label,href})).slice(0,25);
        library.save({...c,kind:"card",id:id+"-"+i,href:safeHref,sources:cardSources?.length?cardSources:undefined,dueAt:Date.now(),updatedAt:Date.now()});seen.add(key);
      }});
    }} disabled={cards.every(c=>library.items.some(i=>i.kind==="card"&&i.title.trim().toLowerCase()===c.title.trim().toLowerCase()))}>Save cards</button>:<button disabled={body.length>65000} onClick={()=>library.save({kind:m.quiz?"quiz":"guide",id,href:safeHref,title:(m.quiz?.title||m.text.replace(/[#*]/g,"").trim().split("\n")[0].slice(0,100)).slice(0,4000),body,sources:sources?.length?sources:undefined,updatedAt:Date.now()})}>Save {m.quiz?"quiz":"guide"}</button>)}
    {!m.quiz&&<><button onClick={()=>follow("Show me a worked example using the same concept.")}>Show example</button><button onClick={()=>follow("Check my understanding with one question. Wait for my answer.")}>Check understanding</button></>}
    </div>
    {library&&<small>{library.status}</small>}
    {m.citations?.some(c=>c.excerpt)?<details><summary>Inspect cited passages</summary>{m.citations.map(c=><blockquote key={c.id}><a href={c.href} target={onOpenCitation?undefined:"_blank"} rel="noreferrer" onClick={(event)=>{if(onOpenCitation&&shouldInterceptCitationClick(event)){event.preventDefault();onOpenCitation(c);}}}>{c.id} · {c.label}</a><p>{c.excerpt}</p></blockquote>)}</details>:!m.quiz&&library?<small>No linked course passage. Verify factual claims in Materials.</small>:null}
  </section>
}
