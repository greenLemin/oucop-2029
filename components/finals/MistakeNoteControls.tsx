'use client';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { StudyItem } from '@/lib/finals/study-items';
import { parseCoursePdfHref } from '@/lib/finals/links';
import {
  MISTAKE_ERROR_CATEGORIES,
  findMistakeNote,
  mistakeNoteId,
  sanitizeObjectiveIds,
  sanitizeStudyHref,
  sanitizeStudySources,
} from '@/lib/finals/mistake-notes';
import { useCitationDrawer } from './citation-drawer-context';
import { cleanSourceLabel, formatCitationLabel } from './Shared';
import type { useStudy } from './useStudy';
import { StatusAnnouncer } from '@/components/ui/status-announcer';
import styles from './MistakeNoteControls.module.css';

const timestamp = () => Date.now();
const NOTE_DEBOUNCE_MS = 400;

export type StudyState = ReturnType<typeof useStudy>;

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

export function mergeScratchpadIntoNote(existingBody: string, scratchpadText: string): string {
  const trimmedScratchpad = scratchpadText.trim();
  if (!trimmedScratchpad) return existingBody;
  if (!existingBody.trim()) return trimmedScratchpad;
  if (existingBody.includes(trimmedScratchpad)) return existingBody;
  return `${existingBody.trimEnd()}\n\n${trimmedScratchpad}`;
}

export function MistakeNoteDrawer({
  questionId,
  stem,
  study,
  href,
  sources,
  objectiveIds,
  sourceHref,
  sourceLabel,
  scratchpadText,
}: {
  attemptId?: string;
  questionId: string;
  stem: string;
  study: StudyState;
  href?: string;
  sources?: { label: string; href: string }[];
  objectiveIds?: string[];
  sourceHref?: string;
  sourceLabel?: string;
  scratchpadText?: string;
}) {
  const { openCitation } = useCitationDrawer();
  const inputPrefix = useId();
  const itemId = mistakeNoteId(questionId);
  const resolved = findMistakeNote(study.items, questionId);
  const note = resolved.item;
  const legacyIds = resolved.legacyIds;
  const [localBody, setLocalBody] = useState<string | null>(null);
  const [localCategory, setLocalCategory] = useState<string | null>(null);
  const pendingRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    item: StudyItem;
    legacyIds: string[];
  } | null>(null);
  const saveRef = useRef(study.save);
  const removeRef = useRef(study.remove);

  useEffect(() => {
    saveRef.current = study.save;
    removeRef.current = study.remove;
  }, [study.save, study.remove]);

  const persist = (item: StudyItem, supersededIds: string[]) => {
    if (!saveRef.current(item)) return false;
    for (const legacyId of supersededIds) {
      if (legacyId !== item.id) removeRef.current(legacyId);
    }
    return true;
  };

  useEffect(() => {
    if (!study.ready) return;
    const pending = pendingRef.current;
    if (!pending || pending.timer) return;
    pendingRef.current = null;
    if (saveRef.current(pending.item)) {
      for (const legacyId of pending.legacyIds) {
        if (legacyId !== pending.item.id) removeRef.current(legacyId);
      }
      setLocalBody(prev => (prev === pending.item.body ? null : prev));
      setLocalCategory(prev => (prev === pending.item.category ? null : prev));
    } else {
      pendingRef.current = pending;
    }
  }, [study.ready]);

  const flushPendingSync = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return false;
    if (pending.timer) clearTimeout(pending.timer);
    pendingRef.current = null;
    if (!saveRef.current(pending.item)) {
      pendingRef.current = { timer: null, item: pending.item, legacyIds: pending.legacyIds };
      return false;
    }
    for (const legacyId of pending.legacyIds) {
      if (legacyId !== pending.item.id) removeRef.current(legacyId);
    }
    return true;
  }, []);

  useEffect(() => {
    const handlePageHide = () => {
      flushPendingSync();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSync();
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushPendingSync();
    };
  }, [flushPendingSync]);

  const buildNextItem = (body: string, category: string | undefined): StudyItem => {
    const resolvedSources = sanitizeStudySources(
      sources?.length
        ? sources
        : sourceHref
          ? [{ label: sourceLabel || 'Source', href: sourceHref }]
          : note?.sources,
    );
    const resolvedHref = sanitizeStudyHref(href) ?? sanitizeStudyHref(note?.href);
    const resolvedObjectiveIds =
      sanitizeObjectiveIds(objectiveIds) ?? sanitizeObjectiveIds(note?.objectiveIds);

    return {
      ...note,
      id: itemId,
      kind: 'note',
      title: stem || note?.title || '',
      body,
      category,
      sources: resolvedSources,
      href: resolvedHref,
      objectiveIds: resolvedObjectiveIds,
      updatedAt: timestamp(),
    };
  };

  const flush = (clearDraft: boolean) => {
    const pending = pendingRef.current;
    if (pending) {
      const savedBody = pending.item.body;
      if (!flushPendingSync()) {
        return false;
      }
      if (clearDraft) {
        setLocalBody(prev => (prev === savedBody ? null : prev));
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
    const nextItem = buildNextItem(body, category);
    if (persist(nextItem, legacyIds)) {
      setLocalBody(null);
      setLocalCategory(null);
    } else {
      pendingRef.current = { timer: null, item: nextItem, legacyIds };
    }
  };

  const handleBodyChange = (nextBody: string) => {
    setLocalBody(nextBody);
    const nextItem = buildNextItem(nextBody, localCategory ?? note?.category);
    if (pendingRef.current?.timer) clearTimeout(pendingRef.current.timer);
    const timer = setTimeout(() => {
      flush(true);
    }, NOTE_DEBOUNCE_MS);
    pendingRef.current = { timer, item: nextItem, legacyIds };
  };

  const trimmedScratchpad = scratchpadText?.trim() ?? '';

  const handleCopyScratchpad = () => {
    if (!trimmedScratchpad) return;
    const pending = pendingRef.current;
    const existing = pending?.item.body ?? localBody ?? note?.body ?? '';
    const nextBody = mergeScratchpadIntoNote(existing, trimmedScratchpad);
    if (nextBody === existing) return;
    setLocalBody(nextBody);
    if (pending?.timer) clearTimeout(pending.timer);
    pendingRef.current = null;
    const nextItem = buildNextItem(nextBody, localCategory ?? note?.category);
    if (persist(nextItem, legacyIds)) {
      setLocalBody(null);
    } else {
      pendingRef.current = { timer: null, item: nextItem, legacyIds };
    }
  };

  const categoryId = `${inputPrefix}-category`;
  const noteInputId = `${inputPrefix}-body`;
  const currentCategory = localCategory ?? note?.category ?? '';
  const hasCustomCategory =
    Boolean(currentCategory) &&
    !(MISTAKE_ERROR_CATEGORIES as readonly string[]).includes(currentCategory);
  const currentBody = localBody ?? note?.body ?? '';
  const scratchpadAlreadyCopied = Boolean(trimmedScratchpad && currentBody.includes(trimmedScratchpad));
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
            value={currentCategory}
            disabled={!study.ready}
            onChange={e => handleCategoryChange(e.target.value)}
          >
            <option value="">Choose a category</option>
            {hasCustomCategory && (
              <option value={currentCategory}>{currentCategory}</option>
            )}
            {MISTAKE_ERROR_CATEGORIES.map(category => (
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
            {parsedSource ? (
              <button
                type="button"
                className={styles.noteSourceLink}
                onClick={(event) =>
                  openCitation(
                    {
                      course: parsedSource.course,
                      documentId: parsedSource.documentId,
                      page: parsedSource.page,
                      label: cleanSourceLabel(sourceLabel || '') || formattedSourceLabel,
                    },
                    event.currentTarget,
                  )
                }
              >
                <span>{formattedSourceLabel}</span>
              </button>
            ) : (
              <a
                className={styles.noteSourceLink}
                href={sourceHref}
                target="_blank"
                rel="noreferrer"
              >
                <span>{formattedSourceLabel}</span>
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            )}
          </div>
        )}
      </div>
      {trimmedScratchpad && (
        <div className={styles.noteScratchpadRow}>
          <div className={styles.noteScratchpadPreview}>
            <span className={styles.noteScratchpadLabel}>Session scratchpad</span>
            <p className={styles.noteScratchpadText}>{trimmedScratchpad}</p>
          </div>
          <button
            type="button"
            className={styles.noteScratchpadAction}
            disabled={!study.ready || scratchpadAlreadyCopied}
            onClick={handleCopyScratchpad}
          >
            {scratchpadAlreadyCopied ? 'Scratchpad copied to note' : 'Copy scratchpad to note'}
          </button>
        </div>
      )}
      {!study.ready && (
        <div className={styles.noteLoading}>
          <StatusAnnouncer message={study.status} />
          {study.retryableError && (
            <button type="button" className={styles.noteRetry} onClick={study.retry}>
              Retry loading notes
            </button>
          )}
        </div>
      )}
    </div>
  );
}
