'use client';
import { useEffect, useState } from 'react';
import type { StudyItem } from '@/lib/finals/study-items';
import { nextReview, planSteps, studyPriorities, type Coverage } from '@/lib/finals/study-plan';
import type { ReviewFilter } from './ReviewNavigation';
import { useStudy } from './useStudy';
import styles from './StudyDesk.module.css';

const timestamp = () => Date.now();

type Miss = { id:string; stem:string; attemptId:string; flagged:boolean; missed:boolean; objectiveIds:string[]; rationale?:string; response?:string; sourceLabel?:string; sourceHref?:string; dueAt?:number };
type Props = {
  course:string;
  coverage:Coverage[];
  misses:Miss[];
  canDrill?:boolean;
  customOnly?:boolean;
  filter?:ReviewFilter;
  onOpenQueue?:()=>void;
};

function parseMistakeId(id: string) {
  if (!id.startsWith('mistake:')) return null;
  const rest = id.slice(8);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { attemptId: rest.slice(0, sep), qid: rest.slice(sep + 1) };
}

export default function StudyDesk({ course, coverage, misses, canDrill, customOnly, filter = 'all', onOpenQueue }: Props) {
  const { items, save, remove, status } = useStudy(course);
  const [clock, setClock] = useState(0);
  useEffect(() => { const refresh = () => setClock(Date.now()); const initial = window.setTimeout(refresh, 0); const interval = window.setInterval(refresh, 60000); return () => { window.clearTimeout(initial); window.clearInterval(interval); }; }, []);
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [selectedNoteId, setSelectedNoteId] = useState('');
  const [printId, setPrintId] = useState<string | null>(null);

  const allowDrills = canDrill ?? !customOnly;
  const tutorView = customOnly ? 'ask' : 'tutor';
  const activeFilter: ReviewFilter = filter === 'missed' || filter === 'flagged' ? filter : 'all';
  const reviewQuestionHref = (attemptId: string, qid: string) =>
    `?view=practice&attempt=${encodeURIComponent(attemptId)}&question=${encodeURIComponent(qid)}&section=queue&filter=${activeFilter}`;

  const confidence = Object.fromEntries(items.filter(i => i.id.startsWith('confidence:')).map(i => [i.id.slice(11), i.confidence || 0]));
  const priorities = studyPriorities(coverage, misses, confidence);
  const focus = priorities[0];
  const relevantMiss = misses.find(m => m.objectiveIds.includes(focus?.id || '') && (m.missed || m.flagged));
  const plan = items.find(i => i.kind === 'plan');
  const minutes = plan?.minutes || 20;
  const steps = planSteps(
    minutes,
    focus?.title || 'your course',
    focus?.id,
    relevantMiss?.attemptId,
    relevantMiss?.id,
    { hasDrills: allowDrills, customOnly, filter: activeFilter },
  );
  const stepId = (index: number) => (focus?.id ?? course) + ':' + minutes + ':' + index;
  const remaining = steps.reduce((sum, step, index) => sum + ((plan?.completed || []).includes(stepId(index)) ? 0 : step.minutes), 0);
  const update = (item: StudyItem, patch: Partial<StudyItem>) => save({ ...item, ...patch, updatedAt: timestamp() });
  const setPlan = (patch: Partial<StudyItem>) => save({ id: 'study-plan', kind: 'plan', title: 'Study plan', body: '', ...plan, ...patch, updatedAt: timestamp() });

  const savedNotes = items.filter(i => i.kind === 'note' && Boolean(i.category || i.body.trim()));
  const selectedMiss = misses.find(m => `mistake:${m.attemptId}:${m.id}` === selectedNoteId);
  const selectedNote = selectedNoteId ? items.find(i => i.id === selectedNoteId) : undefined;
  const selectedLinkTarget = selectedMiss
    ? { attemptId: selectedMiss.attemptId, qid: selectedMiss.id }
    : selectedNoteId ? parseMistakeId(selectedNoteId) : null;
  const putSelectedNote = (patch: Partial<StudyItem>) => {
    if (!selectedNoteId) return;
    const title = selectedMiss?.stem || selectedNote?.title || 'Review question note';
    save({ id: selectedNoteId, kind: 'note', title, body: '', ...selectedNote, ...patch, updatedAt: timestamp() });
  };

  const cards = items.filter(i => i.kind === 'card' && !i.suspended);
  const due = cards.filter(i => !i.dueAt || i.dueAt <= clock);
  const future = cards.filter(i => i.dueAt && i.dueAt > clock).sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
  const saved = items.filter(i => i.kind === 'guide' || i.kind === 'quiz');
  const examDays = plan?.examDate && clock ? Math.ceil((new Date(`${plan.examDate}T23:59:59`).getTime() - clock) / 86400000) : null;
  const printGuide = (id: string) => { setPrintId(id); window.setTimeout(() => { window.print(); setPrintId(null); }, 50); };
  const sources = (item: StudyItem) => item.sources?.map((source, index) => <a key={index} href={source.href} target="_blank" rel="noreferrer">{source.label}</a>);

  return <section className={`${styles.desk} ${printId ? styles.printing : ''}`} aria-label="Study tools">
    <div className={styles.heading}><div><h2>Study tools</h2><p>Study plans, mistake notes, flashcards, and saved guides in one place.</p></div><small>{status}</small></div>
    <div className={styles.grid}>
      <article className={styles.panel}>
        <h3>What to study next</h3>
        {focus ? <>
          <strong>{focus.title}</strong>
          <p>{focus.reason} · {focus.topic}</p>
          <div className={styles.links}>
            {allowDrills && <a href={`?tool=drills&objective=${encodeURIComponent(focus.id)}`}>Practice</a>}
            <a href={`?view=${tutorView}&objective=${encodeURIComponent(focus.id)}&mode=teach`}>Learn</a>
            <a href={`?tool=ai&objective=${encodeURIComponent(focus.id)}`}>AI exam builder</a>
          </div>
        </> : <p>Answer questions to see personalized recommendations.</p>}
      </article>
      <article className={styles.panel}>
        <h3>Make a study plan</h3>
        <label>Exam date <input type="date" value={plan?.examDate || ''} onChange={e => setPlan({ examDate: e.target.value })} /></label>
        {examDays !== null && <p>{examDays < 0 ? 'Exam date has passed. Choose a new date for your next exam.' : examDays === 0 ? 'Exam day is here. Focus on recall and a short review.' : `${examDays} day${examDays === 1 ? '' : 's'} until your exam. ${examDays <= 2 ? 'Prioritize missed questions and recall.' : 'Make time for practice and review.'}`}</p>}
        <label>Time available <select value={minutes} onChange={e => setPlan({ minutes: Number(e.target.value), completed: [] })}>{[10, 20, 30, 60].map(n => <option key={n} value={n}>{n} minutes</option>)}</select></label>
        <p>{remaining} minutes remaining</p>
        <ul className={styles.checks}>{steps.map((step, index) => <li key={step.label}><label><input type="checkbox" checked={(plan?.completed || []).includes(stepId(index))} onChange={e => setPlan({ completed: e.target.checked ? [...(plan?.completed || []), stepId(index)] : (plan?.completed || []).filter(x => x !== stepId(index)) })} /><span><a href={step.href}>{step.label}</a> · {step.minutes} min</span></label></li>)}</ul>
        <button type="button" onClick={() => setPlan({ completed: [] })}>Reset plan</button>
      </article>
    </div>

    <details className={styles.panel} open={savedNotes.length > 0}>
      <summary>Mistake notes · {savedNotes.length}</summary>
      <p>Record an error category or takeaway for any queued question without leaving your study tools.</p>
      {misses.length > 0 ? (
        <label>
          Choose a queued question to annotate
          <select value={selectedNoteId} onChange={e => setSelectedNoteId(e.target.value)}>
            <option value="">Select a missed or flagged question…</option>
            {misses.map(m => {
              const id = `mistake:${m.attemptId}:${m.id}`;
              const hasNote = savedNotes.some(note => note.id === id);
              return <option key={id} value={id}>{hasNote ? '• ' : ''}{m.stem.slice(0, 110)}{m.stem.length > 110 ? '…' : ''}</option>;
            })}
          </select>
        </label>
      ) : (
        <div className={styles.actions}>
          <p>No missed or flagged questions in your queue yet.</p>
          {onOpenQueue && <button type="button" onClick={onOpenQueue}>Open review queue</button>}
        </div>
      )}

      {selectedNoteId && (
        <div className={styles.entry}>
          <strong>{selectedMiss?.stem || selectedNote?.title}</strong>
          <div className={styles.links}>
            {selectedLinkTarget && <a href={reviewQuestionHref(selectedLinkTarget.attemptId, selectedLinkTarget.qid)}>Review question</a>}
            {selectedMiss?.objectiveIds[0] && (
              <a href={`?tool=${allowDrills ? 'drills' : 'ai'}&objective=${encodeURIComponent(selectedMiss.objectiveIds[0])}`}>
                {allowDrills ? 'Practice similar questions' : 'AI exam builder'}
              </a>
            )}
            {selectedMiss?.sourceHref && <a href={selectedMiss.sourceHref}>{selectedMiss.sourceLabel || 'Source'}</a>}
          </div>
          <label>
            Error category
            <select value={selectedNote?.category || ''} onChange={e => putSelectedNote({ category: e.target.value })}>
              <option value="">Choose a category</option>
              <option>Knowledge gap</option>
              <option>Misread question</option>
              <option>Calculation</option>
              <option>Confused concepts</option>
              <option>Other</option>
            </select>
          </label>
          <label>
            My note
            <textarea value={selectedNote?.body || ''} onChange={e => putSelectedNote({ body: e.target.value })} placeholder="What will you remember next time?" />
          </label>
          <div className={styles.actions}>
            <button type="button" onClick={() => setSelectedNoteId('')}>Done editing</button>
          </div>
        </div>
      )}

      {!savedNotes.length && misses.length > 0 && <p>No mistake notes saved yet. Pick a question above to add a category or note.</p>}
      {savedNotes.map(note => {
        const target = parseMistakeId(note.id);
        return (
          <div className={styles.entry} key={note.id}>
            <strong>{note.title}</strong>
            {note.category && <p>Category: {note.category}</p>}
            {note.body && <p className={styles.pre}>{note.body}</p>}
            <div className={styles.actions}>
              {target && <a href={reviewQuestionHref(target.attemptId, target.qid)}>Review question</a>}
              <button type="button" onClick={() => setSelectedNoteId(note.id)}>Edit note</button>
              <button type="button" onClick={() => { if (selectedNoteId === note.id) setSelectedNoteId(''); remove(note.id); }}>Delete</button>
            </div>
          </div>
        );
      })}
    </details>

    <details className={styles.panel} open={due.length > 0}>
      <summary>Review cards · {due.length} due</summary>
      {!due.length && <p>No cards due right now.</p>}
      {due.map(card => (
        <div className={styles.entry} key={card.id}>
          <strong>{card.title}</strong>
          {revealed[card.id] && <><p>{card.body}</p><div className={styles.links}>{sources(card)}</div></>}
          <div className={styles.actions}>
            <button type="button" onClick={() => setRevealed({ ...revealed, [card.id]: !revealed[card.id] })}>{revealed[card.id] ? 'Hide answer' : 'Reveal answer'}</button>
            {revealed[card.id] && <>
              <button type="button" onClick={() => update(card, { streak: 0, dueAt: nextReview(0) })}>Review again</button>
              <button type="button" onClick={() => update(card, { streak: (card.streak || 0) + 1, dueAt: nextReview((card.streak || 0) + 1) })}>Remembered</button>
            </>}
            <button type="button" onClick={() => { setEditing(card.id); setDraft(card.body); }}>Edit</button>
            <button type="button" onClick={() => update(card, { suspended: true })}>Suspend</button>
          </div>
          {editing === card.id && <>
            <textarea aria-label="Edit card answer" value={draft} onChange={e => setDraft(e.target.value)} />
            <button type="button" onClick={() => { update(card, { body: draft }); setEditing(null); }}>Save card</button>
          </>}
        </div>
      ))}
      <details className={styles.subDetails}><summary>Upcoming cards · {future.length}</summary>{future.map(card => <p key={card.id}>{card.title} · {new Date(card.dueAt!).toLocaleDateString()} {sources(card)}</p>)}</details>
      <details className={styles.subDetails}><summary>Suspended cards · {items.filter(i => i.kind === 'card' && i.suspended).length}</summary>{items.filter(i => i.kind === 'card' && i.suspended).map(i => <p key={i.id}>{i.title} <button type="button" onClick={() => update(i, { suspended: false })}>Resume</button></p>)}</details>
    </details>

    <details className={styles.panel}>
      <summary>Saved guides and exams · {saved.length}</summary>
      {!saved.length && <p>Saved guides and exams will appear here.</p>}
      {saved.map(i => (
        <div className={`${styles.entry} ${printId === i.id ? styles.printSelected : ''}`} key={i.id}>
          <strong>{i.title}</strong>
          <p>{i.kind === 'guide' ? 'Study guide' : 'AI exam'}</p>
          {i.body && <p className={styles.pre}>{i.body}</p>}
          <div className={styles.links}>{sources(i)}</div>
          <div className={styles.actions}>
            {i.href && <a href={i.href}>Open</a>}
            {i.kind === 'guide' && <button type="button" onClick={() => printGuide(i.id)}>Print guide</button>}
            <button type="button" onClick={() => remove(i.id)}>Delete</button>
          </div>
        </div>
      ))}
    </details>
  </section>;
}
