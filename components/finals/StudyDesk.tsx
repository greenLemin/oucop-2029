'use client';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronRight, ExternalLink } from 'lucide-react';
import type { StudyItem } from '@/lib/finals/study-items';
import { parseCoursePdfHref } from '@/lib/finals/links';
import {
  ERROR_CATEGORIES,
  MISTAKE_FILTER_ALL,
  MISTAKE_FILTER_UNCATEGORIZED,
  countMistakeCategories,
  filterMistakeNotes,
  getActiveMistakeNotes,
  resolveMistakeNoteHref,
  sanitizeObjectiveIds,
  sanitizeStudyHref,
  sanitizeStudySources,
  type MistakeCategoryFilter,
} from '@/lib/finals/mistake-notes';
import { nextReview, planSteps, studyPriorities, type Coverage, type StudySignal } from '@/lib/finals/study-plan';
import { useCitationDrawer } from './citation-drawer-context';
import { ConfirmDialog } from './ConfirmDialog';
import { cleanSourceLabel, formatCitationLabel } from './Shared';
import type { useStudy } from './useStudy';
import { StatusAnnouncer } from '@/components/ui/status-announcer';
import styles from './StudyDesk.module.css';

const timestamp = () => Date.now();
const NOTE_DEBOUNCE_MS = 400;

export type StudyState = ReturnType<typeof useStudy>;

type Miss = StudySignal & {
  attemptId: string;
};

function confidenceFrom(items: StudyItem[]) {
  return Object.fromEntries(
    items.filter(i => i.id.startsWith('confidence:')).map(i => [i.id.slice(11), i.confidence || 0]),
  );
}

export function NextFocusRibbon({
  coverage,
  misses,
  study,
  clock,
  hasDrills = true,
  customOnly = false,
}: {
  coverage: Coverage[];
  misses: StudySignal[];
  study: StudyState;
  clock: number;
  hasDrills?: boolean;
  customOnly?: boolean;
}) {
  const confidence = useMemo(() => confidenceFrom(study.items), [study.items]);
  const priorities = useMemo(
    () => studyPriorities(coverage, misses, confidence, clock || undefined),
    [coverage, misses, confidence, clock],
  );
  const focus = priorities[0];
  const practiceTool = hasDrills ? 'drills' : 'ai';
  const tutorView = customOnly ? 'ask' : 'tutor';

  return (
    <section className={styles.ribbon} aria-label="What to study next">
      <div className={styles.ribbonMain}>
        <span className={styles.ribbonLabel}>Next focus:</span>
        {focus ? (
          <>
            <span className={styles.ribbonFocus}>
              {focus.topic ? `${focus.topic} · ${focus.title}` : focus.title}
            </span>
            <span className={styles.ribbonSep} aria-hidden="true">|</span>
            <span className={styles.ribbonLinks}>
              <a href={`?tool=${practiceTool}&objective=${encodeURIComponent(focus.id)}`}>Practice</a>
              <a href={`?view=${tutorView}&objective=${encodeURIComponent(focus.id)}&mode=teach`}>Learn</a>
            </span>
          </>
        ) : (
          <span>Answer questions to see personalized recommendations.</span>
        )}
      </div>
      <StatusAnnouncer className={styles.ribbonStatus} message={study.status} />
    </section>
  );
}

export function MistakeNoteButton({
  open,
  hasNote,
  onClick,
  stem,
}: {
  open: boolean;
  hasNote: boolean;
  onClick: () => void;
  stem: string;
}) {
  return (
    <button
      type="button"
      className={`${styles.noteToggle} ${hasNote ? styles.noteToggleActive : ''}`}
      aria-expanded={open}
      aria-label={`${open ? 'Hide' : 'Open'} mistake note for ${stem.slice(0, 100)}`}
      onClick={onClick}
    >
      Note
    </button>
  );
}

export function MistakeNoteDrawer({
  attemptId,
  questionId,
  stem,
  study,
  href,
  sources,
  objectiveIds,
  sourceHref,
  sourceLabel,
}: {
  attemptId: string;
  questionId: string;
  stem: string;
  study: StudyState;
  href?: string;
  sources?: { label: string; href: string }[];
  objectiveIds?: string[];
  sourceHref?: string;
  sourceLabel?: string;
}) {
  const itemId = `mistake:${attemptId}:${questionId}`;
  const note = study.itemsById.get(itemId);
  const [localBody, setLocalBody] = useState<string | null>(null);
  const [localCategory, setLocalCategory] = useState<string | null>(null);
  const pendingRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; item: StudyItem } | null>(null);
  const saveRef = useRef(study.save);

  const resolvedHref = sanitizeStudyHref(href) ?? sanitizeStudyHref(note?.href);
  const resolvedSources = sanitizeStudySources(
    sources?.length
      ? sources
      : sourceHref
        ? [{ label: sourceLabel || 'Source', href: sourceHref }]
        : note?.sources,
  );
  const resolvedObjectiveIds =
    sanitizeObjectiveIds(objectiveIds) ?? sanitizeObjectiveIds(note?.objectiveIds);

  const buildNoteItem = (category: string | undefined, body: string): StudyItem => ({
    ...note,
    id: itemId,
    kind: 'note',
    title: stem,
    body,
    category,
    href: resolvedHref,
    sources: resolvedSources,
    objectiveIds: resolvedObjectiveIds,
    updatedAt: timestamp(),
  });

  useEffect(() => {
    saveRef.current = study.save;
  }, [study.save]);

  useEffect(() => {
    if (!study.ready) return;
    const pending = pendingRef.current;
    if (!pending || pending.timer) return;
    pendingRef.current = null;
    if (saveRef.current(pending.item)) {
      setLocalBody(prev => (prev === pending.item.body ? null : prev));
      setLocalCategory(prev => (prev === pending.item.category ? null : prev));
    } else {
      pendingRef.current = pending;
    }
  }, [study.ready]);

  useEffect(() => {
    return () => {
      const pending = pendingRef.current;
      if (!pending) return;
      if (pending.timer) clearTimeout(pending.timer);
      pendingRef.current = null;
      saveRef.current(pending.item);
    };
  }, []);

  const flush = (clearDraft: boolean) => {
    const pending = pendingRef.current;
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pendingRef.current = null;
      if (!saveRef.current(pending.item)) {
        pendingRef.current = { timer: null, item: pending.item };
        return false;
      }
      if (clearDraft) {
        setLocalBody(prev => (prev === pending.item.body ? null : prev));
      }
    } else if (clearDraft) {
      setLocalBody(null);
    }
    return true;
  };

  const handleCategoryChange = (category: string) => {
    setLocalCategory(category);
    const pending = pendingRef.current;
    const body = pending?.item.body ?? localBody ?? note?.body ?? '';
    if (pending?.timer) clearTimeout(pending.timer);
    pendingRef.current = null;
    const nextItem = buildNoteItem(category, body);
    if (saveRef.current(nextItem)) {
      setLocalBody(null);
      setLocalCategory(null);
    } else {
      pendingRef.current = { timer: null, item: nextItem };
    }
  };

  const handleBodyChange = (nextBody: string) => {
    setLocalBody(nextBody);
    const nextItem = buildNoteItem(localCategory ?? note?.category, nextBody);
    if (pendingRef.current?.timer) clearTimeout(pendingRef.current.timer);
    const timer = setTimeout(() => {
      flush(true);
    }, NOTE_DEBOUNCE_MS);
    pendingRef.current = { timer, item: nextItem };
  };

  const categoryId = `mistake-category-${attemptId}-${questionId}`;
  const noteInputId = `mistake-note-${attemptId}-${questionId}`;
  const currentBody = localBody ?? note?.body ?? '';
  const parsedSource = parseCoursePdfHref(sourceHref);
  const formattedSourceLabel = sourceHref
    ? formatCitationLabel(sourceLabel || 'Source', parsedSource?.page)
    : null;

  return (
    <div className={styles.noteDrawer} data-mistake-drawer={itemId}>
      <div className={`${styles.noteGrid} ${sourceHref ? styles.noteGridWithSource : ''}`}>
        <label className={styles.noteField} htmlFor={categoryId}>
          Error category
          <select
            id={categoryId}
            value={localCategory ?? note?.category ?? ''}
            disabled={!study.ready}
            onChange={e => handleCategoryChange(e.target.value)}
          >
            <option value="">Choose a category</option>
            {ERROR_CATEGORIES.map(category => (
              <option key={category} value={category}>{category}</option>
            ))}
          </select>
        </label>
        <label className={styles.noteField} htmlFor={noteInputId}>
          My note
          <textarea
            id={noteInputId}
            rows={2}
            value={currentBody}
            disabled={!study.ready}
            onChange={e => handleBodyChange(e.target.value)}
            onBlur={() => flush(true)}
            placeholder={study.ready ? 'What will you remember?' : 'Loading notes…'}
          />
        </label>
        {sourceHref && formattedSourceLabel && (
          <div className={styles.noteSource}>
            <a
              className={styles.noteSourceLink}
              href={sourceHref}
              target="_blank"
              rel="noreferrer"
            >
              <span>{formattedSourceLabel}</span>
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          </div>
        )}
      </div>
      {!study.ready && (
        <div className={styles.noteLoading}>
          <span>{study.status}</span>
          {study.status !== 'Loading…' && (
            <button type="button" className={styles.noteRetry} onClick={study.retry}>
              Retry loading notes
            </button>
          )}
        </div>
      )}
    </div>
  );
}

type DisclosureSection = 'plan' | 'cards' | 'mistakes' | 'saved';

type Props = {
  course: string;
  coverage: Coverage[];
  misses: Miss[];
  study: StudyState;
  hasDrills?: boolean;
  customOnly?: boolean;
  initialSection?: 'plan';
};

export default function StudyDesk({
  course,
  coverage,
  misses,
  study,
  hasDrills = true,
  customOnly = false,
  initialSection,
}: Props) {
  const { openCitation } = useCitationDrawer();
  const planStepIdPrefix = useId();
  const cardAnswerIdPrefix = useId();
  const { items, save, remove } = study;
  const [clock, setClock] = useState(0);
  useEffect(() => {
    const refresh = () => setClock(Date.now());
    const initial = window.setTimeout(refresh, 0);
    const interval = window.setInterval(refresh, 60000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, []);
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [mistakeCategoryFilter, setMistakeCategoryFilter] = useState<MistakeCategoryFilter>(MISTAKE_FILTER_ALL);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [draftNoteCategory, setDraftNoteCategory] = useState('');
  const [draftNoteBody, setDraftNoteBody] = useState('');
  const [printId, setPrintId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StudyItem | null>(null);
  const [openSections, setOpenSections] = useState<Record<DisclosureSection, boolean> | null>(() =>
    initialSection === 'plan'
      ? { plan: true, cards: false, mistakes: false, saved: false }
      : null,
  );
  const editButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const confidence = useMemo(() => confidenceFrom(items), [items]);
  const priorities = useMemo(
    () => studyPriorities(coverage, misses, confidence, clock || undefined),
    [coverage, misses, confidence, clock],
  );
  const focus = priorities[0];
  const relevantMiss = misses.find(m => m.objectiveIds.includes(focus?.id || '') && (m.missed || m.flagged));
  const plan = items.find(i => i.kind === 'plan');
  const minutes = plan?.minutes || 20;
  const steps = planSteps(minutes, focus?.title || 'your course', focus?.id, relevantMiss?.attemptId, relevantMiss?.id, {
    hasDrills,
    customOnly,
  });
  const stepId = (index: number) => (focus?.id ?? course) + ':' + minutes + ':' + index;
  const remaining = steps.reduce(
    (sum, step, index) => sum + ((plan?.completed || []).includes(stepId(index)) ? 0 : step.minutes),
    0,
  );
  const update = (item: StudyItem, patch: Partial<StudyItem>) => save({ ...item, ...patch, updatedAt: timestamp() });
  const setPlan = (patch: Partial<StudyItem>) =>
    save({ id: 'study-plan', kind: 'plan', title: 'Study plan', body: '', ...plan, ...patch, updatedAt: timestamp() });
  const cards = items.filter(i => i.kind === 'card' && !i.suspended);
  const due = cards.filter(i => !i.dueAt || i.dueAt <= clock);
  const future = cards.filter(i => i.dueAt && i.dueAt > clock).sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
  const suspended = items.filter(i => i.kind === 'card' && i.suspended);
  const saved = items.filter(i => i.kind === 'guide' || i.kind === 'quiz');
  const mistakeNotes = useMemo(() => getActiveMistakeNotes(items), [items]);
  const mistakeCounts = useMemo(() => countMistakeCategories(mistakeNotes), [mistakeNotes]);
  const effectiveMistakeFilter: MistakeCategoryFilter =
    mistakeCategoryFilter === MISTAKE_FILTER_UNCATEGORIZED && mistakeCounts.uncategorized === 0
      ? MISTAKE_FILTER_ALL
      : mistakeCategoryFilter;
  const visibleMistakeNotes = useMemo(
    () => filterMistakeNotes(mistakeNotes, effectiveMistakeFilter),
    [mistakeNotes, effectiveMistakeFilter],
  );
  const mistakeFilterOptions: { value: MistakeCategoryFilter; label: string; count: number }[] = [
    { value: MISTAKE_FILTER_ALL, label: MISTAKE_FILTER_ALL, count: mistakeCounts.all },
    ...ERROR_CATEGORIES.map((category) => ({
      value: category as MistakeCategoryFilter,
      label: category,
      count: mistakeCounts.byCategory[category],
    })),
    ...(mistakeCounts.uncategorized > 0
      ? [{
          value: MISTAKE_FILTER_UNCATEGORIZED as MistakeCategoryFilter,
          label: MISTAKE_FILTER_UNCATEGORIZED,
          count: mistakeCounts.uncategorized,
        }]
      : []),
  ];
  const activeOpenSections: Record<DisclosureSection, boolean> = openSections ?? (
    initialSection === 'plan'
      ? { plan: true, cards: false, mistakes: false, saved: false }
      : due.length > 0
        ? { plan: false, cards: true, mistakes: false, saved: false }
        : { plan: true, cards: false, mistakes: false, saved: false }
  );
  useEffect(() => {
    if (openSections !== null || !study.ready || !clock) return;
    const hasDue = due.length > 0;
    const timer = window.setTimeout(() => {
      setOpenSections(current =>
        current ?? {
          plan: initialSection === 'plan' || !hasDue,
          cards: initialSection !== 'plan' && hasDue,
          mistakes: false,
          saved: false,
        },
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, [clock, due.length, initialSection, openSections, study.ready]);
  useEffect(() => {
    if (initialSection !== 'plan') return;
    const timer = window.setTimeout(() => {
      setOpenSections(current => (current?.plan ? current : { plan: true, cards: false, mistakes: false, saved: false }));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [initialSection]);
  const toggleSection = (section: DisclosureSection) => {
    setOpenSections(current => {
      const base = current ?? activeOpenSections;
      return { ...base, [section]: !base[section] };
    });
  };
  const cancelEdit = (cardId: string) => {
    setEditing(null);
    setDraft('');
    window.requestAnimationFrame(() => {
      editButtonRefs.current[cardId]?.focus();
    });
  };
  const deleteItemType = deleteTarget?.kind === 'guide' ? 'study guide' : 'quiz';
  const examDays =
    plan?.examDate && clock
      ? Math.ceil((new Date(`${plan.examDate}T23:59:59`).getTime() - clock) / 86400000)
      : null;
  const printGuide = (id: string) => {
    setPrintId(id);
    window.setTimeout(() => {
      window.print();
      setPrintId(null);
    }, 50);
  };
  const renderSourceLink = (href: string, rawLabel: string, key?: number) => {
    const parsed = parseCoursePdfHref(href);
    const label = formatCitationLabel(rawLabel, parsed?.page);
    if (parsed) {
      return (
        <button
          key={key}
          type="button"
          className="citation-pill"
          onClick={(event) =>
            openCitation(
              {
                course: parsed.course,
                documentId: parsed.documentId,
                page: parsed.page,
                label: cleanSourceLabel(rawLabel) || label,
              },
              event.currentTarget,
            )
          }
        >
          {label}
        </button>
      );
    }
    return <a key={key} href={href} target="_blank" rel="noreferrer">{label}</a>;
  };
  const sources = (item: StudyItem) =>
    sanitizeStudySources(item.sources)?.map((source, index) => renderSourceLink(source.href, source.label, index));

  return (
    <section className={`${styles.desk} ${printId ? styles.printing : ''}`} aria-label="Study desk">
      <h2 className={styles.deskHeading}>Study desk</h2>
      <div className={styles.disclosureGroup}>
        <details className={styles.disclosure} open={activeOpenSections.plan}>
          <summary
            className={styles.disclosureSummary}
            onClick={(event) => {
              event.preventDefault();
              toggleSection('plan');
            }}
          >
            <span>Make a study plan · {minutes} min</span>
            <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
          </summary>
          <div className={styles.disclosureBody}>
            <label>
              Exam date
              <input
                type="date"
                value={plan?.examDate || ''}
                onChange={e => setPlan({ examDate: e.target.value })}
              />
            </label>
            {examDays !== null && (
              <p>
                {examDays < 0
                  ? 'Exam date has passed. Choose a new date for your next exam.'
                  : examDays === 0
                    ? 'Exam day is here. Focus on recall and a short review.'
                    : `${examDays} day${examDays === 1 ? '' : 's'} until your exam. ${examDays <= 2 ? 'Prioritize missed questions and recall.' : 'Make time for practice and review.'}`}
              </p>
            )}
            <label>
              Time available
              <select
                value={minutes}
                onChange={e => setPlan({ minutes: Number(e.target.value), completed: [] })}
              >
                {[10, 20, 30, 60].map(n => (
                  <option key={n} value={n}>{n} minutes</option>
                ))}
              </select>
            </label>
            <p>{remaining} minutes remaining</p>
            <ul className={styles.checks}>
              {steps.map((step, index) => {
                const checkboxId = `${planStepIdPrefix}-${index}`;
                return (
                  <li key={step.label}>
                    <label htmlFor={checkboxId} className={styles.checkControl}>
                      <input
                        id={checkboxId}
                        type="checkbox"
                        checked={(plan?.completed || []).includes(stepId(index))}
                        onChange={e =>
                          setPlan({
                            completed: e.target.checked
                              ? [...(plan?.completed || []), stepId(index)]
                              : (plan?.completed || []).filter(x => x !== stepId(index)),
                          })
                        }
                      />
                    </label>
                    <span>
                      <a href={step.href}>{step.label}</a>{' '}
                      <label htmlFor={checkboxId}>
                        <span className="sr-only">Mark {step.label} complete </span>· {step.minutes} min
                      </label>
                    </span>
                  </li>
                );
              })}
            </ul>
            <button type="button" onClick={() => setPlan({ completed: [] })}>Reset plan</button>
          </div>
        </details>

        <details className={styles.disclosure} open={activeOpenSections.cards}>
          <summary
            className={styles.disclosureSummary}
            onClick={(event) => {
              event.preventDefault();
              toggleSection('cards');
            }}
          >
            <span>Review cards · {due.length} due</span>
            <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
          </summary>
          <div className={styles.disclosureBody}>
            {!due.length && <p>No cards due right now.</p>}
            {due.map((card, index) => {
              const isRevealed = Boolean(revealed[card.id]);
              const answerId = `${cardAnswerIdPrefix}-${index}`;
              return (
              <div className={styles.entry} key={card.id}>
                <strong>{card.title}</strong>
                {isRevealed && (
                  <div id={answerId}>
                    <p>{card.body}</p>
                    <div className={styles.links}>{sources(card)}</div>
                  </div>
                )}
                <div className={styles.actions}>
                  <button
                    type="button"
                    aria-expanded={isRevealed}
                    aria-controls={isRevealed ? answerId : undefined}
                    onClick={() => setRevealed({ ...revealed, [card.id]: !revealed[card.id] })}
                  >
                    {isRevealed ? 'Hide answer' : 'Reveal answer'}
                  </button>
                  {isRevealed && (
                    <>
                      <button
                        type="button"
                        onClick={() => update(card, { streak: 0, dueAt: nextReview(0) })}
                      >
                        Review again
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          update(card, {
                            streak: (card.streak || 0) + 1,
                            dueAt: nextReview((card.streak || 0) + 1),
                          })
                        }
                      >
                        Remembered
                      </button>
                    </>
                  )}
                  <button
                    ref={(node) => {
                      if (node) editButtonRefs.current[card.id] = node;
                      else delete editButtonRefs.current[card.id];
                    }}
                    type="button"
                    onClick={() => {
                      setEditing(card.id);
                      setDraft(card.body);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (editing === card.id) {
                        setEditing(null);
                        setDraft('');
                      }
                      update(card, { suspended: true });
                    }}
                  >
                    Suspend
                  </button>
                </div>
                {editing === card.id && (
                  <div
                    className={styles.cardEditor}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        cancelEdit(card.id);
                      }
                    }}
                  >
                    <textarea
                      aria-label="Edit card answer"
                      autoFocus
                      value={draft}
                      onChange={e => setDraft(e.target.value)}
                    />
                    <div className={styles.actions}>
                      <button
                        type="button"
                        onClick={() => {
                          update(card, { body: draft });
                          setEditing(null);
                          setDraft('');
                        }}
                      >
                        Save card
                      </button>
                      <button
                        type="button"
                        onClick={() => cancelEdit(card.id)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
              );
            })}
            <details className={styles.subDisclosure}>
              <summary>Upcoming cards · {future.length}</summary>
              {future.map(card => (
                <p key={card.id}>
                  {card.title} · {new Date(card.dueAt!).toLocaleDateString()} {sources(card)}
                </p>
              ))}
            </details>
            <details className={styles.subDisclosure}>
              <summary>Suspended cards · {suspended.length}</summary>
              {suspended.map(i => (
                <p key={i.id}>
                  {i.title}{' '}
                  <button type="button" onClick={() => update(i, { suspended: false })}>
                    Resume
                  </button>
                </p>
              ))}
            </details>
          </div>
        </details>

        <details className={styles.disclosure} open={activeOpenSections.mistakes}>
          <summary
            className={styles.disclosureSummary}
            onClick={(event) => {
              event.preventDefault();
              toggleSection('mistakes');
            }}
          >
            <span>Mistake notes · {mistakeNotes.length}</span>
            <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
          </summary>
          <div className={styles.disclosureBody}>
            {!mistakeNotes.length ? (
              <p>No mistake notes yet. Add a note while reviewing an exam question or from your review queue.</p>
            ) : (
              <>
                <div
                  className={styles.mistakeFilterBar}
                  role="group"
                  aria-label="Filter mistake notes by error category"
                >
                  {mistakeFilterOptions.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={styles.mistakeFilterChip}
                      aria-pressed={effectiveMistakeFilter === option.value}
                      onClick={() => setMistakeCategoryFilter(option.value)}
                    >
                      {option.label} · {option.count}
                    </button>
                  ))}
                </div>
                {!visibleMistakeNotes.length ? (
                  <div className={styles.mistakeEmptyFilter}>
                    <p>No mistake notes in {effectiveMistakeFilter}.</p>
                    <button
                      type="button"
                      onClick={() => setMistakeCategoryFilter(MISTAKE_FILTER_ALL)}
                    >
                      Show all notes
                    </button>
                  </div>
                ) : (
                  visibleMistakeNotes.map((note) => {
                    const reviewHref = resolveMistakeNoteHref(course, note);
                    const noteSources = sources(note);
                    const trimmedCategory = note.category?.trim() ?? '';
                    const isEditingNote = editingNoteId === note.id;
                    const hasCustomDraftCategory =
                      Boolean(draftNoteCategory.trim()) &&
                      !ERROR_CATEGORIES.includes(draftNoteCategory.trim() as (typeof ERROR_CATEGORIES)[number]);

                    return (
                      <div className={styles.entry} key={note.id}>
                        <div className={styles.mistakeHeader}>
                          <span
                            className={`${styles.mistakeCategoryBadge} ${!trimmedCategory ? styles.mistakeCategoryBadgeMuted : ''}`}
                          >
                            {trimmedCategory || MISTAKE_FILTER_UNCATEGORIZED}
                          </span>
                        </div>
                        <strong>{note.title || 'Untitled question'}</strong>
                        {note.body?.trim() && <p className={styles.pre}>{note.body}</p>}
                        {noteSources?.length ? <div className={styles.links}>{noteSources}</div> : null}
                        <div className={styles.actions}>
                          {reviewHref && <a href={reviewHref}>Open question</a>}
                          <button
                            type="button"
                            onClick={() => {
                              if (isEditingNote) {
                                setEditingNoteId(null);
                              } else {
                                setEditingNoteId(note.id);
                                setDraftNoteCategory(note.category ?? '');
                                setDraftNoteBody(note.body ?? '');
                              }
                            }}
                          >
                            {isEditingNote ? 'Close editor' : 'Edit'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (isEditingNote) setEditingNoteId(null);
                              remove(note.id);
                            }}
                          >
                            Delete
                          </button>
                        </div>
                        {isEditingNote && (
                          <div className={styles.mistakeEditForm}>
                            <label>
                              Error category
                              <select
                                aria-label="Edit error category"
                                value={draftNoteCategory}
                                onChange={(e) => setDraftNoteCategory(e.target.value)}
                              >
                                <option value="">Choose a category</option>
                                {ERROR_CATEGORIES.map((category) => (
                                  <option key={category} value={category}>
                                    {category}
                                  </option>
                                ))}
                                {hasCustomDraftCategory && (
                                  <option value={draftNoteCategory}>{draftNoteCategory}</option>
                                )}
                              </select>
                            </label>
                            <label>
                              My note
                              <textarea
                                aria-label="Edit mistake note"
                                value={draftNoteBody}
                                onChange={(e) => setDraftNoteBody(e.target.value)}
                              />
                            </label>
                            <div className={styles.actions}>
                              <button
                                type="button"
                                onClick={() => {
                                  update(note, {
                                    category: draftNoteCategory,
                                    body: draftNoteBody,
                                    href: sanitizeStudyHref(note.href),
                                    sources: sanitizeStudySources(note.sources),
                                    objectiveIds: sanitizeObjectiveIds(note.objectiveIds),
                                  });
                                  setEditingNoteId(null);
                                }}
                              >
                                Save note
                              </button>
                              <button type="button" onClick={() => setEditingNoteId(null)}>
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </>
            )}
          </div>
        </details>

        <details className={styles.disclosure} open={activeOpenSections.saved}>
          <summary
            className={styles.disclosureSummary}
            onClick={(event) => {
              event.preventDefault();
              toggleSection('saved');
            }}
          >
            <span>Saved guides and quizzes · {saved.length}</span>
            <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
          </summary>
          <div className={styles.disclosureBody}>
            {!saved.length && <p>Saved guides and quizzes will appear here.</p>}
            {saved.map(i => (
              <div
                className={`${styles.entry} ${printId === i.id ? styles.printSelected : ''}`}
                key={i.id}
              >
                <strong>{i.title}</strong>
                <p>{i.kind === 'guide' ? 'Study guide' : 'Quiz'}</p>
                {i.body && <p className={styles.pre}>{i.body}</p>}
                <div className={styles.links}>{sources(i)}</div>
                <div className={styles.actions}>
                  {i.href && <a href={i.href}>Open</a>}
                  {i.kind === 'guide' && (
                    <button type="button" onClick={() => printGuide(i.id)}>Print guide</button>
                  )}
                  <button type="button" onClick={() => setDeleteTarget(i)}>Delete</button>
                </div>
              </div>
            ))}
          </div>
        </details>
      </div>
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget ? `Delete ${deleteItemType}?` : 'Delete saved item?'}
        message={
          deleteTarget
            ? `Delete the ${deleteItemType} “${deleteTarget.title}”? This cannot be undone.`
            : ''
        }
        confirmLabel="Delete"
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (!deleteTarget) return;
          remove(deleteTarget.id);
        }}
      />
    </section>
  );
}
