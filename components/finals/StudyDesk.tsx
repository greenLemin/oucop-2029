'use client';
import { useEffect, useRef, useState } from 'react';
import type { StudyItem } from '@/lib/finals/study-items';
import { nextReview, planSteps, studyPriorities, type Coverage } from '@/lib/finals/study-plan';
import { useStudy } from './useStudy';
import styles from './StudyDesk.module.css';

const timestamp = () => Date.now();

type Miss = { id:string; stem:string; attemptId:string; flagged:boolean; missed:boolean; objectiveIds:string[]; rationale?:string; response?:string; sourceLabel?:string; sourceHref?:string; dueAt?:number };
type Props = { course:string; coverage:Coverage[]; misses:Miss[]; onDue?:()=>void; dueCount:number };

export default function StudyDesk({ course, coverage, misses, onDue, dueCount }: Props) {
  const { items, save, remove, status } = useStudy(course);
  const [clock, setClock] = useState(0);
  useEffect(() => { const refresh = () => setClock(Date.now()); const initial = window.setTimeout(refresh, 0); const interval = window.setInterval(refresh, 60000); return () => { window.clearTimeout(initial); window.clearInterval(interval); }; }, []);
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [printId, setPrintId] = useState<string | null>(null);
  const [undoEntry, setUndoEntry] = useState<{ item: StudyItem; deletedAt: number } | null>(null);
  const undoTimer = useRef<number | null>(null);
  useEffect(() => () => { if (undoTimer.current !== null) window.clearTimeout(undoTimer.current); }, []);
  const deleteSaved = (item: StudyItem) => {
    const deletedAt = Math.max(timestamp(), item.updatedAt + 1);
    if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
    remove(item.id);
    setUndoEntry({ item: { ...item }, deletedAt });
    undoTimer.current = window.setTimeout(() => { setUndoEntry(null); undoTimer.current = null; }, 6000);
  };
  const undoDelete = () => {
    if (!undoEntry) return;
    if (undoTimer.current !== null) { window.clearTimeout(undoTimer.current); undoTimer.current = null; }
    save({ ...undoEntry.item, deleted: false, updatedAt: Math.max(timestamp(), undoEntry.deletedAt + 1) });
    setUndoEntry(null);
  };
  const confidence = Object.fromEntries(items.filter(i => i.id.startsWith('confidence:')).map(i => [i.id.slice(11), i.confidence || 0]));
  const priorities = studyPriorities(coverage, misses, confidence);
  const focus = priorities[0];
  const relevantMiss = misses.find(m => m.objectiveIds.includes(focus?.id || '') && (m.missed || m.flagged));
  const plan = items.find(i => i.kind === 'plan');
  const minutes = plan?.minutes || 20;
  const steps = planSteps(minutes, focus?.title || 'your course', focus?.id, relevantMiss?.attemptId, relevantMiss?.id);
  const stepId=(index:number)=>(focus?.id??course)+":"+minutes+":"+index;
  const remaining = steps.reduce((sum, step, index) => sum + ((plan?.completed || []).includes(stepId(index)) ? 0 : step.minutes), 0);
  const update = (item: StudyItem, patch: Partial<StudyItem>) => save({ ...item, ...patch, updatedAt: timestamp() });
  const setPlan = (patch: Partial<StudyItem>) => save({ id: 'study-plan', kind: 'plan', title: 'Study plan', body: '', ...plan, ...patch, updatedAt: timestamp() });
  const cards = items.filter(i => i.kind === 'card' && !i.suspended);
  const due = cards.filter(i => !i.dueAt || i.dueAt <= clock);
  const future = cards.filter(i => i.dueAt && i.dueAt > clock).sort((a,b) => (a.dueAt || 0) - (b.dueAt || 0));
  const saved = items.filter(i => i.kind === 'guide' || i.kind === 'quiz');
  const examDays = plan?.examDate && clock ? Math.ceil((new Date(`${plan.examDate}T23:59:59`).getTime() - clock) / 86400000) : null;
  const printGuide = (id:string) => { setPrintId(id); window.setTimeout(() => { window.print(); setPrintId(null); }, 50); };
  const sources = (item:StudyItem) => item.sources?.map((source,index) => <a key={index} href={source.href} target="_blank" rel="noreferrer">{source.label}</a>);
  return <section className={`${styles.desk} ${printId ? styles.printing : ''}`} aria-label="Study desk">
    <div className={styles.heading}><div><h2>Study desk</h2><p>Your next steps, in one place.</p></div><small>{status}</small></div>
    <div className={styles.grid}>
      <article className={styles.panel}><h3>What to study next</h3>{focus ? <><strong>{focus.title}</strong><p>{focus.reason} · {focus.topic}</p><div className={styles.links}><a href={`?tool=drills&objective=${encodeURIComponent(focus.id)}`}>Practice</a><a href={`?view=tutor&objective=${encodeURIComponent(focus.id)}&mode=teach`}>Learn</a><a href={`?tool=ai&objective=${encodeURIComponent(focus.id)}`}>Build a quiz</a></div></> : <p>Answer questions to see personalized recommendations.</p>}{dueCount > 0 && onDue && <button onClick={onDue}>Review {dueCount} due question{dueCount === 1 ? '' : 's'}</button>}</article>
      <article className={styles.panel}><h3>Make a study plan</h3><label>Exam date <input type="date" value={plan?.examDate || ''} onChange={e => setPlan({ examDate:e.target.value })}/></label>{examDays !== null && <p>{examDays < 0 ? 'Exam date has passed. Choose a new date for your next exam.' : examDays === 0 ? 'Exam day is here. Focus on recall and a short review.' : `${examDays} day${examDays === 1 ? '' : 's'} until your exam. ${examDays <= 2 ? 'Prioritize missed questions and recall.' : 'Make time for practice and review.'}`}</p>}<label>Time available <select value={minutes} onChange={e => setPlan({ minutes:Number(e.target.value), completed:[] })}>{[10,20,30,60].map(n => <option key={n} value={n}>{n} minutes</option>)}</select></label><p>{remaining} minutes remaining</p><ul className={styles.checks}>{steps.map((step,index) => <li key={step.label}><label><input type="checkbox" checked={(plan?.completed || []).includes(stepId(index))} onChange={e => setPlan({ completed:e.target.checked ? [...(plan?.completed || []), stepId(index)] : (plan?.completed || []).filter(x => x !== stepId(index)) })}/><span><a href={step.href}>{step.label}</a> · {step.minutes} min</span></label></li>)}</ul><button onClick={() => setPlan({ completed:[] })}>Reset plan</button></article>
    </div>
    <details className={styles.panel}><summary>Mistake notebook · {misses.length}</summary><p>Keep a note about what you want to remember next time.</p>{!misses.length && <p>No mistakes or flagged questions yet.</p>}{misses.map(m => { const id = `mistake:${m.attemptId}:${m.id}`; const note = items.find(i => i.id === id); const put = (patch:Partial<StudyItem>) => save({ id, kind:'note', title:m.stem, body:'', ...note, ...patch, updatedAt:timestamp() }); return <details className={styles.entry} key={id}><summary>{m.stem}</summary>{m.response && <p>Your answer: {m.response}</p>}{m.rationale && <p>{m.rationale}</p>}<div className={styles.links}><a href={`?attempt=${encodeURIComponent(m.attemptId)}&question=${encodeURIComponent(m.id)}`}>Review question</a>{m.objectiveIds[0] && <a href={`?tool=drills&objective=${encodeURIComponent(m.objectiveIds[0])}`}>Practice similar questions</a>}{m.sourceHref && <a href={m.sourceHref}>{m.sourceLabel || 'Source'}</a>}</div><label>Error category <select value={note?.category || ''} onChange={e => put({category:e.target.value})}><option value="">Choose a category</option><option>Knowledge gap</option><option>Misread question</option><option>Calculation</option><option>Confused concepts</option><option>Other</option></select></label><label>My note <textarea value={note?.body || ''} onChange={e => put({body:e.target.value})} placeholder="What will you remember?"/></label></details>; })}</details>
    <details className={styles.panel} open={due.length > 0}><summary>Review cards · {due.length} due</summary>{!due.length && <p>No cards due right now.</p>}{due.map(card => <div className={styles.entry} key={card.id}><strong>{card.title}</strong>{revealed[card.id] && <><p>{card.body}</p><div className={styles.links}>{sources(card)}</div></>}<div className={styles.actions}><button onClick={() => setRevealed({...revealed,[card.id]:!revealed[card.id]})}>{revealed[card.id] ? 'Hide answer' : 'Reveal answer'}</button>{revealed[card.id] && <><button onClick={() => update(card,{streak:0,dueAt:nextReview(0)})}>Review again</button><button onClick={() => update(card,{streak:(card.streak || 0)+1,dueAt:nextReview((card.streak || 0)+1)})}>Remembered</button></>}<button onClick={() => { setEditing(card.id); setDraft(card.body); }}>Edit</button><button onClick={() => update(card,{suspended:true})}>Suspend</button></div>{editing === card.id && <><textarea aria-label="Edit card answer" value={draft} onChange={e => setDraft(e.target.value)}/><button onClick={() => { update(card,{body:draft}); setEditing(null); }}>Save card</button></>}</div>)}<details><summary>Upcoming cards · {future.length}</summary>{future.map(card => <p key={card.id}>{card.title} · {new Date(card.dueAt!).toLocaleDateString()} {sources(card)}</p>)}</details><details><summary>Suspended cards · {items.filter(i => i.kind === 'card' && i.suspended).length}</summary>{items.filter(i => i.kind === 'card' && i.suspended).map(i => <p key={i.id}>{i.title} <button onClick={() => update(i,{suspended:false})}>Resume</button></p>)}</details></details>
    <details className={styles.panel}><summary>Saved guides and quizzes · {saved.length}</summary>{!saved.length && <p>Saved guides and quizzes will appear here.</p>}{saved.map(i => <div className={`${styles.entry} ${printId === i.id ? styles.printSelected : ''}`} key={i.id}><strong>{i.title}</strong><p>{i.kind === 'guide' ? 'Study guide' : 'Quiz'}</p>{i.body && <p className={styles.pre}>{i.body}</p>}<div className={styles.links}>{sources(i)}</div><div className={styles.actions}>{i.href && <a href={i.href}>Open</a>}{i.kind === 'guide' && <button onClick={() => printGuide(i.id)}>Print guide</button>}<button type="button" onClick={() => deleteSaved(i)}>Delete</button></div></div>)}</details>
    {undoEntry && <div className={styles.undoToast} role="status" aria-live="polite"><span>Deleted “{undoEntry.item.title || (undoEntry.item.kind === 'guide' ? 'Study guide' : 'Quiz')}”.</span><button type="button" onClick={undoDelete}>Undo</button></div>}
  </section>;
}
