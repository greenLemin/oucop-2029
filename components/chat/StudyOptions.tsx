"use client";

import { useId, useState } from "react";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { modes, type Preferences, type StudyMode } from "@/lib/chat/study";
import { stripCitationMarkers } from "@/lib/chat/citations";
import { EARLIER_REPLY } from "@/lib/chat/follow-up-prompts";
import type { Message } from "./types";
import type { useStudy } from "../finals/useStudy";
import { ChatMarkdown } from "./LazyChatMarkdown";
import {
  cardCitationSources,
  cardLines,
  parseFlashcardSegments,
} from "./flashcards";
import styles from "./StudyOptions.module.css";

export { cardLines };

const DEPTH_LABELS: Record<Preferences["depth"], string> = {
  brief: "Brief",
  standard: "Standard",
  detailed: "Detailed",
};

const DIFFICULTY_LABELS: Record<Preferences["difficulty"], string> = {
  foundational: "Foundational",
  exam: "Exam level",
  challenge: "Challenge",
};

export function StudyOptions({value,set,ocr,setOcr,busy}:{value:Preferences;set:(value:Preferences)=>void;ocr:boolean;setOcr:(v:boolean)=>void;busy:boolean}) {
  const modeId = useId();
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const practice=value.mode==="quiz"||value.mode==="cards";
  const countLabel = `${value.count} ${value.mode==="quiz"?"Q":value.count===1?"card":"cards"}`;
  const summaryLabel = practice
    ? `Study: ${modes[value.mode]} · ${countLabel} · ${DIFFICULTY_LABELS[value.difficulty]}`
    : `Study: ${modes[value.mode]} · ${DEPTH_LABELS[value.depth]}`;
  return (
    <div className={styles.studyBar} data-expanded={expanded ? "true" : "false"}>
      <button
        type="button"
        className={styles.summaryButton}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={styles.summaryMain}>
          <SlidersHorizontal size={16} className={styles.summaryIcon} aria-hidden="true" />
          <span className={styles.summaryText}>{summaryLabel}</span>
          {ocr && <span className={styles.ocrBadge}>Scan PDFs</span>}
        </span>
        <span className={styles.summaryAction}>
          <span>Options</span>
          <ChevronDown size={16} className={styles.summaryChevron} aria-hidden="true" />
        </span>
      </button>
      <div id={panelId} className={styles.toolsPanel}>
        <div className={styles.toolsPanelInner}>
          <div className={styles.tools} role="group" aria-label="Study settings">
            <div className={styles.modeGroup}>
              <label className={styles.modeLabel} htmlFor={modeId}>Study mode</label>
              <select id={modeId} disabled={busy} value={value.mode} onChange={e=>set({...value,mode:e.target.value as Preferences["mode"]})}>
                {Object.entries(modes).map(([key,label])=><option key={key} value={key}>{label}</option>)}
              </select>
            </div>
            {practice?<><select disabled={busy} aria-label="Number of items" value={value.count} onChange={e=>set({...value,count:Number(e.target.value)})}>
              {[1,3,5,8,10,12].map(n=><option key={n} value={n}>{n} {value.mode==="quiz"?"Q":n===1?"card":"cards"}</option>)}
            </select><select disabled={busy} aria-label="Difficulty" value={value.difficulty} onChange={e=>set({...value,difficulty:e.target.value as Preferences["difficulty"]})}><option value="foundational">Foundational</option><option value="exam">Exam level</option><option value="challenge">Challenge</option></select></>:<select aria-label="Answer length" disabled={busy} value={value.depth} onChange={e=>set({...value,depth:e.target.value as Preferences["depth"]})}><option value="brief">Brief</option><option value="standard">Standard</option><option value="detailed">Detailed</option></select>}
            <label className={styles.ocrLabel} title="Read scanned pages on this device when attaching a PDF"><input type="checkbox" checked={ocr} disabled={busy} onChange={e=>setOcr(e.target.checked)}/> Scan PDFs</label>
          </div>
        </div>
      </div>
    </div>
  );
}
export type Library=Omit<ReturnType<typeof useStudy>,"syncRevision"> & {href:string; review:string};

function FlashcardItem({
  title,
  body,
  citations,
  defaultOpen,
}: {
  title: string;
  body: string;
  citations?: Message["citations"];
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      className={styles.card}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className={styles.cardSummary}>
        <span className={styles.cardTitle}>
          <ChatMarkdown text={title} citations={citations} inline />
        </span>
        <ChevronDown
          size={16}
          className={styles.cardChevron}
          aria-hidden="true"
        />
      </summary>
      <div className={`${styles.cardBody} chat-markdown`}>
        <ChatMarkdown text={body} citations={citations} />
      </div>
    </details>
  );
}

export function SaveResponse({m,library,follow,latest=false,busy=false}:{m:Message;library?:Library;follow:(prompt:string, mode?:StudyMode)=>void;latest?:boolean;busy?:boolean}){
  const segments=parseFlashcardSegments(m.text);
  const cards=segments.flatMap(segment=>segment.kind==="cards"?segment.cards:[]);
  const firstCardSegmentIndex=segments.findIndex(segment=>segment.kind==="cards");
  const id="answer-"+m.id;
  const [saveError, setSaveError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const saved=library?.items.some(i=>i.id===id)||(cards.length>0&&cards.every(c=>library?.items.some(i=>i.kind==="card"&&i.title.trim().toLowerCase()===c.title.trim().toLowerCase())));
  const storageLoading = Boolean(library && !library.ready && !library.retryableError);
  const storageUnavailable = Boolean(library && !library.ready && library.retryableError);
  const showSaveError = Boolean(library && (saveError || storageUnavailable));
  const errorMessage = saveError || (storageUnavailable ? "Study storage unavailable. Retry to save." : "");
  const sources=m.quiz?.attempt?.results.flatMap(({source})=>source?[{label:source.label,href:source.href}]:[])??m.citations?.map(({id,label,href})=>({id,label,href}));
  const body=m.quiz?m.quiz.questions.map((q,i)=>{
    const result=m.quiz?.attempt?.results.find(r=>r.id===q.id);
    return [String(i+1)+". "+q.prompt,...q.choices,result?"Correct answer: "+q.choices[result.answer]+" — "+result.rationale:""].join("\n");
  }).join("\n\n"):m.text;
  const allCardsSaved = Boolean(
    library && cards.every(c=>library.items.some(i=>i.kind==="card"&&i.title.trim().toLowerCase()===c.title.trim().toLowerCase())),
  );
  const askAbout = (request: string, mode: StudyMode = "ask") => {
    if (latest) return follow(request, mode);
    const topic = stripCitationMarkers(m.text.slice(0, 360)).replace(/\s+/g, " ").trim();
    follow(`${request}${EARLIER_REPLY}${topic}${m.text.length > 360 ? "…" : ""}`, mode);
  };
  return <section className={styles.saved}>
    {cards.length > 0 && segments.map((segment, segmentIndex) =>
      segment.kind === "markdown" ? (
        <ChatMarkdown
          key={`md-${segmentIndex}`}
          text={segment.text}
          citations={m.citations}
          highlight
          className="chat-markdown"
        />
      ) : (
        <div key={`cards-${segmentIndex}`} className={styles.cardList}>
          {segment.cards.map((c, i) => (
            <FlashcardItem
              key={i}
              title={c.title}
              body={c.body}
              citations={m.citations}
              defaultOpen={segmentIndex === firstCardSegmentIndex && i === 0}
            />
          ))}
        </div>
      ),
    )}
    <div className={styles.actions}>{library&&(saved?<a href={library.review}>Saved in Study desk</a>:cards.length?<button type="button" onClick={()=>{
      if (!library.ready) return;
      const seen=new Set(library.items.filter(i=>i.kind==="card").map(i=>i.title.trim().toLowerCase()));
      let failed = false;
      cards.forEach((c,i)=>{const key=c.title.trim().toLowerCase();if(!seen.has(key)){
        const ok = library.save({...c,kind:"card",id:id+"-"+i,href:library.href,sources:cardCitationSources(c,m.citations),dueAt:Date.now(),updatedAt:Date.now()});
        if (ok) {
          seen.add(key);
        } else {
          failed = true;
        }
      }});
      setSaveError(failed ? "Could not save cards to Study desk. Try again." : "");
    }} disabled={!library.ready || allCardsSaved}>{storageLoading ? "Loading study desk…" : "Save cards to Review"}</button>:<button type="button" disabled={!library.ready || body.length>65000} onClick={()=>{
      if (!library.ready) return;
      const ok = library.save({kind:m.quiz?"quiz":"guide",id,href:library.href,title:m.quiz?.title||stripCitationMarkers(m.text).replace(/[#*]/g,"").trim().split("\n")[0].slice(0,100),body,sources,updatedAt:Date.now()});
      setSaveError(ok ? "" : `Could not save ${m.quiz ? "quiz" : "guide"} to Study desk. Try again.`);
    }}>{storageLoading ? "Loading study desk…" : `Save ${m.quiz?"quiz":"guide"}`}</button>)}
    {!m.quiz && !latest && (
      <button type="button" className={styles.follow} aria-expanded={expanded} onClick={()=>setExpanded(open=>!open)}>Follow up</button>
    )}
    {!m.quiz&&(latest||expanded)&&<>
      <button type="button" className={styles.follow} disabled={busy} onClick={()=>askAbout("Can you explain that more simply?")}>Simplify</button>
      <button type="button" className={styles.follow} disabled={busy} onClick={()=>askAbout("Show a worked example using the same concept.")}>Show example</button>
      <button type="button" className={styles.follow} disabled={busy} onClick={()=>askAbout("Check my understanding with one new question.")}>Check understanding</button>
      {!cards.length && <button type="button" className={styles.follow} disabled={busy} onClick={()=>askAbout("Make flashcards from that.", "cards")}>Make flashcards</button>}
    </>}
    </div>
    {showSaveError && library && (
      <div className={styles.saveErrorRow} role="alert">
        <span>{errorMessage}</span>
        <button
          type="button"
          className={styles.saveRetryBtn}
          onClick={() => {
            setSaveError("");
            library.retry();
          }}
        >
          Retry
        </button>
      </div>
    )}
    {!m.citations?.length&&!m.quiz&&library?<small>No linked course passage. Verify factual claims in Materials.</small>:null}
  </section>
}
