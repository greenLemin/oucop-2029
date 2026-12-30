'use client';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronRight, ExternalLink, FileText, FolderOpen, Keyboard, RotateCw, Upload } from 'lucide-react';
import type { StudyItem, StudyOcclusion, StudySource } from '@/lib/finals/study-items';
import type { DocumentSummary } from '@/lib/finals/types';
import { extractHighlightQuery } from '@/lib/finals/citation-navigation';
import {
  compareCardAnswer,
  loadTypeAnswerMode,
  saveTypeAnswerMode,
  subscribeTypeAnswerMode,
} from '@/lib/finals/card-diff';
import { parseCoursePdfHref, sourceLink } from '@/lib/finals/links';
import { MAX_MASK_LABEL_LENGTH, getActiveMaskInfo } from '@/lib/finals/occlusion';
import {
  MISTAKE_ERROR_CATEGORIES,
  MISTAKE_FILTER_ALL,
  MISTAKE_FILTER_UNCATEGORIZED,
  countMistakeCategories,
  findMistakeNote,
  listMistakeNotes,
  mistakeNoteId,
  resolveMistakeCategoryBucket,
  resolveMistakeNoteHref,
  sanitizeObjectiveIds,
  sanitizeStudyHref,
  sanitizeStudySources,
  type MistakeCategoryFilter,
} from '@/lib/finals/mistake-notes';
import { REVIEW_BATCH_SIZES } from '@/lib/finals/review-batch';
import {
  DEFAULT_CARD_EASE,
  daysUntilExam,
  planSteps,
  previewCardIntervals,
  scheduleSm2Card,
  studyPriorities,
  type CardRating,
  type Coverage,
  type StudySignal,
} from '@/lib/finals/study-plan';
import {
  buildExportFilename,
  downloadTextFile,
  formatCardsAnkiTsv,
  formatCardsCsv,
  formatMistakeNotesCsv,
  formatMistakeNotesMarkdown,
} from '@/lib/finals/study-export';
import {
  MAX_IMPORT_CARDS,
  buildImportedCardItems,
  delimiterLabel,
  parseStudyCardImport,
  validateImportFileSize,
  type ColumnMapping,
  type ImportDelimiter,
} from '@/lib/finals/study-import';
import { attemptLink } from './client';
import { useCitationDrawer, type CitationDrawerContextValue } from './citation-drawer-context';
import { ConfirmDialog } from './ConfirmDialog';
import { Empty, cleanSourceLabel, formatCitationLabel } from './Shared';
import { ChatMarkdown, preloadChatMarkdown } from '../chat/LazyChatMarkdown';
import { OcclusionComposer } from './OcclusionComposer';
import { OcclusionOverlay } from './OcclusionOverlay';
import { PdfPageCanvas } from './PdfPageCanvas';
import { useReviewBatchSize } from './useReviewBatchSize';
import type { useStudy } from './useStudy';
import {
  FilterStatusRegion,
  StatusAnnouncer,
  useFilterStatusAnnouncement,
} from '@/components/ui/status-announcer';
import styles from './StudyDesk.module.css';

const timestamp = () => Date.now();
const NOTE_DEBOUNCE_MS = 400;

function formatNoteDate(ms: number) {
  if (!ms || !Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

const useIsomorphicLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect;

const itemCitationsCache = new WeakMap<
  NonNullable<StudyItem['sources']>,
  { id: string; label: string; href: string; excerpt?: string }[] | undefined
>();

export function itemCitations(
  item: StudyItem,
): { id: string; label: string; href: string; excerpt?: string }[] | undefined {
  const rawSources = item.sources;
  if (!rawSources?.length) return undefined;
  if (itemCitationsCache.has(rawSources)) {
    return itemCitationsCache.get(rawSources);
  }
  const safe = sanitizeStudySources(rawSources);
  if (!safe?.length) {
    itemCitationsCache.set(rawSources, undefined);
    return undefined;
  }
  const withIds = safe
    .filter(
      (source): source is StudySource & { id: string } =>
        Boolean(source.id),
    )
    .map(({ id, label, href, excerpt }) =>
      excerpt ? { id, label, href, excerpt } : { id, label, href },
    );
  const result = withIds.length ? withIds : undefined;
  itemCitationsCache.set(rawSources, result);
  return result;
}

export function buildStudyCitationRequest(
  href: string,
  rawLabel: string,
  rawExcerpt?: string,
) {
  const parsed = parseCoursePdfHref(href);
  if (!parsed) return null;
  const label = formatCitationLabel(rawLabel, parsed.page);
  const excerpt = rawExcerpt?.trim() || undefined;
  return {
    course: parsed.course,
    documentId: parsed.documentId,
    page: parsed.page,
    label: cleanSourceLabel(rawLabel) || label,
    excerpt,
    highlightQuery: extractHighlightQuery(excerpt),
  };
}

function renderSourceLinkWith(
  href: string,
  rawLabel: string,
  onOpenCitation: CitationDrawerContextValue['openCitation'],
  key?: number,
  rawExcerpt?: string,
) {
  const parsed = parseCoursePdfHref(href);
  const label = formatCitationLabel(rawLabel, parsed?.page);
  const request = buildStudyCitationRequest(href, rawLabel, rawExcerpt);
  if (request) {
    return (
      <button
        key={key}
        type="button"
        className="citation-pill"
        onClick={(event) => onOpenCitation(request, event.currentTarget)}
      >
        {label}
      </button>
    );
  }
  return <a key={key} href={href} target="_blank" rel="noreferrer">{label}</a>;
}

function renderStudyItemSources(
  item: StudyItem,
  onOpenCitation: CitationDrawerContextValue['openCitation'],
) {
  const safe = sanitizeStudySources(item.sources);
  if (!safe?.length) return undefined;
  const seenHrefs = new Set<string>();
  return safe
    .filter((source) => {
      if (seenHrefs.has(source.href)) return false;
      seenHrefs.add(source.href);
      return true;
    })
    .map((source, index) =>
      renderSourceLinkWith(source.href, source.label, onOpenCitation, index, source.excerpt),
    );
}

export type StudyState = ReturnType<typeof useStudy>;

type Miss = StudySignal & {
  attemptId: string;
  stem?: string;
  sourceHref?: string;
  sourceLabel?: string;
};

function confidenceFrom(items: StudyItem[]): Record<string, { confidence: number; objectiveIds?: string[] }> {
  return Object.fromEntries(
    items
      .filter(i => i.id.startsWith('confidence:'))
      .map(i => [i.id.slice(11), { confidence: i.confidence || 0, objectiveIds: i.objectiveIds }]),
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
            {focus.reason && (
              <span className={styles.ribbonReason}>
                {focus.reason}
              </span>
            )}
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
      <div className={styles.ribbonStatusWrap}>
        <StatusAnnouncer className={styles.ribbonStatus} message={study.status} />
        {study.retryableError && (
          <button
            type="button"
            className={styles.ribbonRetry}
            onClick={study.retry}
          >
            Retry
          </button>
        )}
      </div>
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

type DisclosureSection = 'plan' | 'cards' | 'saved' | 'notes';
export type StudyDeskSection = DisclosureSection | 'upcoming' | 'suspended';

type DeleteTarget =
  | { kind: 'guide' | 'quiz' | 'card'; id: string; title: string }
  | { kind: 'mistake-note'; questionId: string; ids: string[]; title: string };

type UndoCardSnapshot = {
  card: StudyItem;
  wasRevealed: boolean;
};

function ActiveOcclusionSlide({
  course,
  card,
  occlusion,
  revealed,
  documentTitle,
}: {
  course: string;
  card: StudyItem;
  occlusion: StudyOcclusion;
  revealed: boolean;
  documentTitle?: string;
}) {
  const [pdfError, setPdfError] = useState<{ cardId: string; message: string } | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [totalPages, setTotalPages] = useState<number | null>(null);

  const activeError = pdfError?.cardId === card.id ? pdfError.message : null;
  const resolvedTitle = documentTitle || card.sources?.[0]?.label || 'Course slide';
  const pdfUrl = sourceLink(course, {
    documentId: occlusion.documentId,
    page: null,
    label: resolvedTitle,
  });
  const activeMask = getActiveMaskInfo(occlusion);

  const handleTotalPages = useCallback((total: number) => {
    if (Number.isInteger(total) && total > 0) setTotalPages(total);
  }, []);

  const handleLoadError = useCallback(
    (error: { message: string }) => {
      setPdfError({
        cardId: card.id,
        message: error.message || 'Could not load this course PDF slide right now.',
      });
    },
    [card.id],
  );

  if (activeError) {
    return (
      <div className={styles.occlusionFallback} role="alert" data-occlusion-fallback="true">
        <div className={styles.occlusionFallbackRow}>
          <span>{activeError}</span>
          <button
            type="button"
            className={styles.toolbarBtn}
            onClick={() => {
              setPdfError(null);
              setRetryToken((token) => token + 1);
            }}
          >
            <RotateCw size={14} aria-hidden="true" />
            <span>Retry PDF</span>
          </button>
        </div>
        <p className={styles.occlusionFallbackText}>
          <strong>Slide:</strong> {resolvedTitle} · p. {occlusion.page} (Mask {activeMask.index} of {activeMask.total})
        </p>
        {revealed && (activeMask.mask?.label || card.body.trim()) && (
          <p className={styles.occlusionFallbackText}>
            <strong>Answer:</strong> {activeMask.mask?.label || card.body.trim()}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className={styles.occlusionCardStage} data-occlusion-stage="true">
      <PdfPageCanvas
        pdfUrl={pdfUrl}
        page={occlusion.page}
        zoom={100}
        retryToken={retryToken}
        documentTitle={resolvedTitle}
        totalPages={totalPages}
        onTotalPages={handleTotalPages}
        onLoadError={handleLoadError}
        overlay={
          <OcclusionOverlay
            mode="review"
            masks={occlusion.masks}
            activeMaskId={occlusion.activeMaskId}
            revealed={revealed}
          />
        }
      />
    </div>
  );
}

function CardInlineEditor({
  idPrefix,
  front,
  back,
  maskLabel,
  onFrontChange,
  onBackChange,
  onMaskLabelChange,
  onSave,
  onCancel,
  saveDisabled = false,
  allowEmptyBack = false,
}: {
  idPrefix: string;
  front: string;
  back: string;
  maskLabel?: string;
  onFrontChange: (value: string) => void;
  onBackChange: (value: string) => void;
  onMaskLabelChange?: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  saveDisabled?: boolean;
  allowEmptyBack?: boolean;
}) {
  const frontId = `${idPrefix}-front`;
  const maskLabelId = `${idPrefix}-mask-label`;
  const backId = `${idPrefix}-back`;
  const canSave = Boolean(front.trim() && (allowEmptyBack || back.trim())) && !saveDisabled;

  return (
    <form
      className={styles.cardEditor}
      data-card-editor="true"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSave) return;
        onSave();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <label htmlFor={frontId}>
        {allowEmptyBack ? 'Prompt' : 'Front'}
        <textarea
          id={frontId}
          rows={2}
          autoFocus
          value={front}
          onChange={e => onFrontChange(e.target.value)}
        />
      </label>
      {onMaskLabelChange && (
        <label htmlFor={maskLabelId}>
          Target mask label (optional)
          <input
            id={maskLabelId}
            type="text"
            maxLength={MAX_MASK_LABEL_LENGTH}
            value={maskLabel ?? ''}
            onChange={e => onMaskLabelChange(e.target.value)}
            placeholder="Optional answer label for the highlighted mask"
          />
        </label>
      )}
      <label htmlFor={backId}>
        {allowEmptyBack ? 'Note shown on reveal (optional)' : 'Back'}
        <textarea
          id={backId}
          rows={3}
          value={back}
          onChange={e => onBackChange(e.target.value)}
        />
      </label>
      <div className={styles.actions}>
        <button
          type="submit"
          className={styles.cardPrimaryBtn}
          disabled={!canSave}
        >
          Save card
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

type FlashcardQueueRowBaseProps = {
  card: StudyItem;
  index: number;
  cardEditorIdPrefix: string;
  isEditing: boolean;
  editFront: string;
  editBack: string;
  editMaskLabel: string;
  studyReady: boolean;
  onRegisterEditButton: (cardId: string, node: HTMLButtonElement | null) => void;
  onStartEdit: (card: StudyItem) => void;
  onDelete: (card: StudyItem) => void;
  onEditFrontChange: (value: string) => void;
  onEditBackChange: (value: string) => void;
  onEditMaskLabelChange: (value: string) => void;
  onSaveEdit: (card: StudyItem) => void;
  onCancelEdit: (cardId: string) => void;
  onOpenCitation: CitationDrawerContextValue['openCitation'];
};

function FlashcardQueueRow({
  card,
  index,
  cardEditorIdPrefix,
  idPrefixSegment,
  showDueDate,
  toggleLabel,
  onToggle,
  isEditing,
  editFront,
  editBack,
  editMaskLabel,
  studyReady,
  onRegisterEditButton,
  onStartEdit,
  onDelete,
  onEditFrontChange,
  onEditBackChange,
  onEditMaskLabelChange,
  onSaveEdit,
  onCancelEdit,
  onOpenCitation,
}: FlashcardQueueRowBaseProps & {
  idPrefixSegment: 'upcoming' | 'suspended';
  showDueDate: boolean;
  toggleLabel: string;
  onToggle: (card: StudyItem) => void;
}) {
  const editButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      onRegisterEditButton(card.id, node);
    },
    [card.id, onRegisterEditButton],
  );
  const cardSources = renderStudyItemSources(card, onOpenCitation);
  return (
    <div className={styles.queueRow}>
      <div className={styles.queueRowHeader}>
        <div className={styles.queueRowInfo}>
          <span className={styles.queueRowTitle}>
            <ChatMarkdown text={card.title} citations={itemCitations(card)} inline />
          </span>
          {showDueDate && card.dueAt != null && (
            <span className={styles.queueRowMeta}>
              {new Date(card.dueAt).toLocaleDateString()}
            </span>
          )}
          {cardSources && cardSources.length > 0 && (
            <span className={styles.links}>{cardSources}</span>
          )}
        </div>
        <div className={styles.queueRowActions}>
          <button
            ref={editButtonRef}
            type="button"
            className={styles.toolbarBtn}
            aria-expanded={isEditing}
            disabled={!studyReady}
            onClick={() => onStartEdit(card)}
          >
            Edit
          </button>
          <button
            type="button"
            className={styles.toolbarBtn}
            disabled={!studyReady}
            onClick={() => onToggle(card)}
          >
            {toggleLabel}
          </button>
          <button
            type="button"
            className={styles.toolbarBtnDanger}
            disabled={!studyReady}
            onClick={() => onDelete(card)}
          >
            Delete
          </button>
        </div>
      </div>
      {isEditing && (
        <CardInlineEditor
          idPrefix={`${cardEditorIdPrefix}-${idPrefixSegment}-${index}`}
          front={editFront}
          back={editBack}
          maskLabel={card.occlusion ? editMaskLabel : undefined}
          onFrontChange={onEditFrontChange}
          onBackChange={onEditBackChange}
          onMaskLabelChange={card.occlusion ? onEditMaskLabelChange : undefined}
          onSave={() => onSaveEdit(card)}
          onCancel={() => onCancelEdit(card.id)}
          saveDisabled={!studyReady}
          allowEmptyBack={Boolean(card.occlusion)}
        />
      )}
    </div>
  );
}

export const UpcomingCardRow = memo(function UpcomingCardRow({
  onSuspend,
  ...props
}: FlashcardQueueRowBaseProps & {
  onSuspend: (card: StudyItem) => void;
}) {
  return (
    <FlashcardQueueRow
      {...props}
      idPrefixSegment="upcoming"
      showDueDate
      toggleLabel="Suspend"
      onToggle={onSuspend}
    />
  );
});

export const SuspendedCardRow = memo(function SuspendedCardRow({
  onResume,
  ...props
}: FlashcardQueueRowBaseProps & {
  onResume: (card: StudyItem) => void;
}) {
  return (
    <FlashcardQueueRow
      {...props}
      idPrefixSegment="suspended"
      showDueDate={false}
      toggleLabel="Resume"
      onToggle={onResume}
    />
  );
});

export const SavedGuideRow = memo(function SavedGuideRow({
  item,
  isPrinting,
  studyReady,
  onPrint,
  onDelete,
  onOpenCitation,
}: {
  item: StudyItem;
  isPrinting: boolean;
  studyReady: boolean;
  onPrint: (id: string) => void;
  onDelete: (item: StudyItem) => void;
  onOpenCitation: CitationDrawerContextValue['openCitation'];
}) {
  const savedCitations = itemCitations(item);
  const itemSources = renderStudyItemSources(item, onOpenCitation);
  return (
    <div
      className={`${styles.entry} ${isPrinting ? styles.printSelected : ''}`}
    >
      <strong>{item.title}</strong>
      <p>{item.kind === 'guide' ? 'Study guide' : 'Quiz'}</p>
      {item.body && (
        <ChatMarkdown
          text={item.body}
          citations={savedCitations}
          className={`${styles.guideBody} chat-markdown`}
        />
      )}
      <div className={styles.links}>{itemSources}</div>
      <div className={styles.actions}>
        {item.href && <a href={item.href}>Open</a>}
        {item.kind === 'guide' && (
          <button type="button" onClick={() => onPrint(item.id)}>Print guide</button>
        )}
        <button
          type="button"
          disabled={!studyReady}
          onClick={() => onDelete(item)}
        >
          Delete
        </button>
      </div>
    </div>
  );
});

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(
    target.closest(
      '[contenteditable="true"], [data-card-editor="true"], [data-card-composer="true"], [data-card-importer="true"], [data-occlusion-composer="true"], [data-occlusion-overlay="edit"], [role="dialog"]',
    ),
  );
}

type Props = {
  course: string;
  coverage: Coverage[];
  misses: Miss[];
  study: StudyState;
  documents?: DocumentSummary[];
  hasDrills?: boolean;
  customOnly?: boolean;
  initialSection?: 'plan';
  initialOpenSections?: Partial<Record<StudyDeskSection, boolean>>;
  dueQuestionCount?: number;
  spacedReviewBusy?: boolean;
  onStartSpacedReview?: (batchSize: number) => void;
};

export default function StudyDesk({
  course,
  coverage,
  misses,
  study,
  documents = [],
  hasDrills = true,
  customOnly = false,
  initialSection,
  initialOpenSections,
  dueQuestionCount = 0,
  spacedReviewBusy = false,
  onStartSpacedReview,
}: Props) {
  const { openCitation } = useCitationDrawer();
  const planStepIdPrefix = useId();
  const dueQuestionsHeadingId = useId();
  const cardAnswerIdPrefix = useId();
  const cardEditorIdPrefix = useId();
  const cardComposerIdPrefix = useId();
  const cardImporterIdPrefix = useId();
  const { items, save, saveMany, remove } = study;
  const [batchSize, setBatchSize] = useReviewBatchSize();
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
  const [editFront, setEditFront] = useState('');
  const [editBack, setEditBack] = useState('');
  const [editMaskLabel, setEditMaskLabel] = useState('');
  const [creatingCard, setCreatingCard] = useState(false);
  const [newCardMode, setNewCardMode] = useState<'text' | 'occlusion'>('text');
  const [newCardFront, setNewCardFront] = useState('');
  const [newCardBack, setNewCardBack] = useState('');
  const [createReversedCard, setCreateReversedCard] = useState(false);
  const [savedPrimaryDraft, setSavedPrimaryDraft] = useState<{
    id: string;
    front: string;
    back: string;
  } | null>(null);
  const [typedAnswerDraft, setTypedAnswerDraft] = useState<{
    cardId: string;
    text: string;
  }>({ cardId: '', text: '' });
  const typeAnswerMode = useSyncExternalStore(
    subscribeTypeAnswerMode,
    loadTypeAnswerMode,
    () => false,
  );
  const [importingCards, setImportingCards] = useState(false);
  const [importText, setImportText] = useState('');
  const [importFileName, setImportFileName] = useState('');
  const [importFileError, setImportFileError] = useState('');
  const [importDelimiter, setImportDelimiter] = useState<ImportDelimiter>('auto');
  const [skipDuplicateFronts, setSkipDuplicateFronts] = useState(true);
  const [importColumnOverride, setImportColumnOverride] = useState<Partial<ColumnMapping> | null>(null);
  const [pinnedCardId, setPinnedCardId] = useState<string | null>(null);
  const [undoSnapshot, setUndoSnapshot] = useState<UndoCardSnapshot | null>(null);
  const [cardAnnouncement, setCardAnnouncement] = useState('');
  const [planError, setPlanError] = useState('');
  const [draftExamDate, setDraftExamDate] = useState<string | null>(null);
  const [cardError, setCardError] = useState('');
  const [noteSaveError, setNoteSaveError] = useState('');
  const [printId, setPrintId] = useState<string | null>(null);
  const [noteFilter, setNoteFilter] = useState<MistakeCategoryFilter>(MISTAKE_FILTER_ALL);
  const [editingNoteQuestionId, setEditingNoteQuestionId] = useState<string | null>(null);
  const [noteCategoryDraft, setNoteCategoryDraft] = useState('');
  const [noteBodyDraft, setNoteBodyDraft] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [exportStatus, setExportStatus] = useState('');
  const [openSections, setOpenSections] = useState<Record<StudyDeskSection, boolean> | null>(() =>
    initialSection === 'plan'
      ? { plan: true, cards: false, saved: false, notes: false, upcoming: false, suspended: false, ...initialOpenSections }
      : null,
  );
  const editButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const newCardButtonRef = useRef<HTMLButtonElement | null>(null);
  const importCardsButtonRef = useRef<HTMLButtonElement | null>(null);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);

  const confidence = useMemo(() => confidenceFrom(items), [items]);
  const mistakeNotes = useMemo(() => listMistakeNotes(items), [items]);
  const missesByQuestionId = useMemo(
    () => new Map(misses.map(miss => [miss.id, miss])),
    [misses],
  );
  const mistakeCounts = useMemo(
    () => countMistakeCategories(mistakeNotes.map(entry => entry.item)),
    [mistakeNotes],
  );
  const effectiveNoteFilter: MistakeCategoryFilter =
    noteFilter === MISTAKE_FILTER_UNCATEGORIZED && mistakeCounts.uncategorized === 0
      ? MISTAKE_FILTER_ALL
      : noteFilter;
  const noteFilterOptions: { value: MistakeCategoryFilter; label: string; count: number }[] = [
    { value: MISTAKE_FILTER_ALL, label: MISTAKE_FILTER_ALL, count: mistakeCounts.all },
    ...MISTAKE_ERROR_CATEGORIES.map(category => ({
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
  const filteredMistakeNotes = useMemo(
    () =>
      effectiveNoteFilter === MISTAKE_FILTER_ALL
        ? mistakeNotes
        : mistakeNotes.filter(
            entry => resolveMistakeCategoryBucket(entry.item.category) === effectiveNoteFilter,
          ),
    [effectiveNoteFilter, mistakeNotes],
  );
  const priorities = useMemo(
    () => studyPriorities(coverage, misses, confidence, clock || undefined),
    [coverage, misses, confidence, clock],
  );
  const focus = priorities[0];
  const relevantMiss = misses.find(
    m => m.objectiveIds.includes(focus?.id || '') && (m.missed || m.flagged || m.unsure || confidence[m.id]?.confidence === 1),
  );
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
  const update = useCallback(
    (item: StudyItem, patch: Partial<StudyItem>) => save({ ...item, ...patch, updatedAt: timestamp() }),
    [save],
  );
  const setPlan = (patch: Partial<StudyItem>) => {
    if (!study.ready && study.retryableError) {
      setPlanError('Study storage is not ready yet. Please wait or retry.');
      return false;
    }
    if (!study.ready && patch.examDate !== undefined) {
      setDraftExamDate(patch.examDate);
    }
    const ok = study.patch('study-plan', (current) => ({
      id: 'study-plan',
      kind: 'plan',
      title: 'Study plan',
      body: '',
      ...current,
      ...patch,
      updatedAt: timestamp(),
    }));
    if (!study.ready) {
      setPlanError('');
      return false;
    }
    if (!ok) {
      setPlanError('Could not save your study plan. Try again.');
      return false;
    }
    setPlanError('');
    return true;
  };
  const cards = useMemo(() => items.filter(i => i.kind === 'card' && !i.suspended), [items]);
  const due = useMemo(() => {
    const dueCards = cards
      .filter(i => !i.dueAt || i.dueAt <= clock)
      .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0) || a.id.localeCompare(b.id));
    if (!pinnedCardId) return dueCards;
    const pinnedIdx = dueCards.findIndex(c => c.id === pinnedCardId);
    if (pinnedIdx <= 0) return dueCards;
    return [dueCards[pinnedIdx], ...dueCards.slice(0, pinnedIdx), ...dueCards.slice(pinnedIdx + 1)];
  }, [cards, clock, pinnedCardId]);
  const activeCard = due[0] ?? null;
  const isRevealed = activeCard ? Boolean(revealed[activeCard.id]) : false;
  const typedAnswer =
    activeCard && typedAnswerDraft.cardId === activeCard.id ? typedAnswerDraft.text : '';
  const activeCardExpectedAnswer = activeCard
    ? activeCard.occlusion
      ? getActiveMaskInfo(activeCard.occlusion).mask?.label?.trim() || activeCard.body
      : activeCard.body
    : '';
  const canTypeAnswer = Boolean(
    activeCard && (!activeCard.occlusion || activeCardExpectedAnswer.trim().length > 0),
  );
  const activeCardDiff = useMemo(
    () =>
      activeCard &&
      canTypeAnswer &&
      isRevealed &&
      typeAnswerMode &&
      typedAnswer.trim().length > 0
        ? compareCardAnswer(typedAnswer, activeCardExpectedAnswer)
        : null,
    [activeCard, activeCardExpectedAnswer, canTypeAnswer, isRevealed, typeAnswerMode, typedAnswer],
  );
  const activeCardPreviews = useMemo(
    () => (activeCard ? previewCardIntervals(activeCard, clock) : null),
    [activeCard, clock],
  );
  const future = useMemo(
    () => cards.filter(i => i.dueAt && i.dueAt > clock).sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0)),
    [cards, clock],
  );
  const suspended = useMemo(() => items.filter(i => i.kind === 'card' && i.suspended), [items]);
  const saved = useMemo(() => items.filter(i => i.kind === 'guide' || i.kind === 'quiz'), [items]);
  const defaultOpenSections: Record<StudyDeskSection, boolean> =
    initialSection === 'plan'
      ? { plan: true, cards: false, saved: false, notes: false, upcoming: false, suspended: false }
      : due.length > 0
        ? { plan: false, cards: true, saved: false, notes: false, upcoming: false, suspended: false }
        : { plan: true, cards: false, saved: false, notes: false, upcoming: false, suspended: false };
  const activeOpenSections: Record<StudyDeskSection, boolean> = openSections ?? (
    initialOpenSections
      ? { ...defaultOpenSections, ...initialOpenSections }
      : defaultOpenSections
  );
  const gradeActiveCard = useCallback((rating: CardRating) => {
    if (!activeCard || !study.ready) return;
    const now = timestamp();
    const scheduled = scheduleSm2Card(activeCard, rating, now);
    const ok = update(activeCard, {
      streak: scheduled.streak,
      ease: scheduled.ease,
      intervalDays: scheduled.intervalDays,
      lapses: scheduled.lapses,
      dueAt: scheduled.dueAt,
      lastReviewedAt: scheduled.lastReviewedAt,
    });
    if (!ok) {
      setCardError('Could not save your card rating. Your progress was not updated.');
      setCardAnnouncement('Could not save your card rating. Your progress was not updated.');
      return;
    }
    setCardError('');
    setUndoSnapshot({ card: { ...activeCard }, wasRevealed: Boolean(revealed[activeCard.id]) });
    setRevealed(prev => {
      const next = { ...prev };
      delete next[activeCard.id];
      return next;
    });
    setTypedAnswerDraft({ cardId: '', text: '' });
    setPinnedCardId(prev => (prev === activeCard.id ? null : prev));
    if (editing === activeCard.id) {
      setEditing(null);
      setEditFront('');
      setEditBack('');
    }
    setCardAnnouncement(`Graded ${rating}. Next review in ${scheduled.preview}.`);
  }, [activeCard, editing, revealed, study.ready, update]);

  const handleUndo = useCallback(() => {
    if (!undoSnapshot || !study.ready) return;
    const restored = undoSnapshot.card;
    if (!save({ ...restored, updatedAt: timestamp() })) {
      setCardError('Could not restore the previous card. Try again.');
      setCardAnnouncement('Could not restore the previous card.');
      return;
    }
    setCardError('');
    setPinnedCardId(restored.id);
    setRevealed(prev => ({ ...prev, [restored.id]: undoSnapshot.wasRevealed }));
    setTypedAnswerDraft({ cardId: '', text: '' });
    setUndoSnapshot(null);
    setCardAnnouncement('Restored previous card.');
  }, [save, study.ready, undoSnapshot]);

  const handleCreateCard = () => {
    const front = newCardFront.trim();
    const back = newCardBack.trim();
    if (!front || !back || !study.ready) return;
    const now = timestamp();
    const makeCardId = (suffix = '') =>
      `card:${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${now}${suffix}`}`;

    let primaryId: string;
    if (
      savedPrimaryDraft &&
      savedPrimaryDraft.front === front &&
      savedPrimaryDraft.back === back
    ) {
      primaryId = savedPrimaryDraft.id;
    } else {
      primaryId = makeCardId('-fwd');
      const created: StudyItem = {
        id: primaryId,
        kind: 'card',
        title: front,
        body: back,
        streak: 0,
        ease: DEFAULT_CARD_EASE,
        intervalDays: 0,
        lapses: 0,
        updatedAt: now,
      };
      if (!save(created)) {
        setCardError('Could not save your new flashcard. Your draft was kept.');
        setCardAnnouncement('Could not save your new flashcard. Your draft was kept.');
        return;
      }
    }

    if (createReversedCard) {
      const reversed: StudyItem = {
        id: makeCardId('-rev'),
        kind: 'card',
        title: back,
        body: front,
        streak: 0,
        ease: DEFAULT_CARD_EASE,
        intervalDays: 0,
        lapses: 0,
        updatedAt: now + 1,
      };
      if (!save(reversed)) {
        setSavedPrimaryDraft({ id: primaryId, front, back });
        setCardError(
          'Saved the front-to-back card, but could not save the reversed card. Your draft was kept so you can retry.',
        );
        setCardAnnouncement(
          'Saved the front-to-back card, but could not save the reversed card. Your draft was kept.',
        );
        return;
      }
    }

    setCardError('');
    setSavedPrimaryDraft(null);
    setClock(now);
    setPinnedCardId(primaryId);
    setNewCardFront('');
    setNewCardBack('');
    setCreateReversedCard(false);
    setCreatingCard(false);
    setCardAnnouncement(
      createReversedCard
        ? 'Saved new flashcard and reversed card to due queue.'
        : 'Saved new flashcard to due queue.',
    );
    window.requestAnimationFrame(() => {
      newCardButtonRef.current?.focus();
    });
  };

  const cancelNewCard = () => {
    setCardError('');
    setSavedPrimaryDraft(null);
    setCreatingCard(false);
    setNewCardMode('text');
    setNewCardFront('');
    setNewCardBack('');
    setCreateReversedCard(false);
    window.requestAnimationFrame(() => {
      newCardButtonRef.current?.focus();
    });
  };

  const handleSaveOcclusionCards = (createdCards: StudyItem[]) => {
    if (!createdCards.length || !study.ready) return;
    let savedCount = 0;
    for (const card of createdCards) {
      if (save(card)) savedCount++;
    }
    if (savedCount === 0) {
      setCardError('Could not save your occlusion cards. Your draft was kept.');
      setCardAnnouncement('Could not save your occlusion cards. Your draft was kept.');
      return;
    }
    const now = timestamp();
    setCardError('');
    setClock(now);
    setPinnedCardId(createdCards[0]!.id);
    setCreatingCard(false);
    setNewCardMode('text');
    setCardAnnouncement(
      `Saved ${savedCount} occlusion ${savedCount === 1 ? 'card' : 'cards'} to due queue.`,
    );
    window.requestAnimationFrame(() => {
      newCardButtonRef.current?.focus();
    });
  };

  const resetImportDraft = () => {
    setImportText('');
    setImportFileName('');
    setImportFileError('');
    setImportDelimiter('auto');
    setSkipDuplicateFronts(true);
    setImportColumnOverride(null);
    if (importFileInputRef.current) {
      importFileInputRef.current.value = '';
    }
  };

  const cancelImportCards = () => {
    setCardError('');
    setImportingCards(false);
    resetImportDraft();
    window.requestAnimationFrame(() => {
      importCardsButtonRef.current?.focus();
    });
  };

  const openImportCards = () => {
    setCardError('');
    setSavedPrimaryDraft(null);
    setCreatingCard(false);
    setNewCardMode('text');
    setNewCardFront('');
    setNewCardBack('');
    setCreateReversedCard(false);
    clearEditDraft();
    setImportingCards(true);
  };

  const importPreview = useMemo(
    () =>
      parseStudyCardImport(importText, {
        delimiter: importDelimiter,
        skipDuplicates: skipDuplicateFronts,
        existingItems: items,
        columnMapping: importColumnOverride ?? undefined,
        maxCards: MAX_IMPORT_CARDS,
      }),
    [importColumnOverride, importDelimiter, importText, items, skipDuplicateFronts],
  );

  const handleImportFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const sizeError = validateImportFileSize(file.size);
    if (sizeError) {
      setImportFileError(sizeError);
      setImportFileName('');
      event.target.value = '';
      return;
    }
    setImportFileError('');
    setImportFileName(file.name);
    setImportColumnOverride(null);
    void file
      .text()
      .then((content) => {
        setImportText(content);
      })
      .catch(() => {
        setImportFileError('Could not read the selected file. Try choosing it again or pasting the rows.');
      });
  };

  const handleImportCards = () => {
    if (!study.ready || importPreview.importableRows.length === 0) return;
    const now = timestamp();
    const newCards = buildImportedCardItems(importPreview.importableRows, {
      now,
      maxCards: MAX_IMPORT_CARDS,
    });
    if (!newCards.length) return;
    if (!saveMany(newCards)) {
      setCardError('Could not save imported flashcards. Your draft was kept.');
      setCardAnnouncement('Could not save imported flashcards. Your draft was kept.');
      return;
    }
    const importedCount = newCards.length;
    const skippedCount = importPreview.skippedDuplicateCount;
    setCardError('');
    setClock(now);
    setPinnedCardId(newCards[0]!.id);
    setImportingCards(false);
    resetImportDraft();
    const summaryParts = [
      `Imported ${importedCount} ${importedCount === 1 ? 'flashcard' : 'flashcards'} to due queue`,
    ];
    if (skippedCount > 0) {
      summaryParts.push(`${skippedCount} ${skippedCount === 1 ? 'duplicate' : 'duplicates'} skipped`);
    }
    setCardAnnouncement(`${summaryParts.join(' · ')}.`);
    window.requestAnimationFrame(() => {
      importCardsButtonRef.current?.focus();
    });
  };

  useEffect(() => {
    if (!activeOpenSections.cards || editing !== null || creatingCard || importingCards || deleteTarget !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (document.querySelector('dialog[open]')) return;
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;
      const key = event.key;
      if ((key === 'z' || key === 'Z') && !event.shiftKey) {
        if (!undoSnapshot) return;
        event.preventDefault();
        handleUndo();
        return;
      }
      if (event.ctrlKey || event.metaKey) return;
      if (key === ' ' || event.code === 'Space') {
        if (!activeCard) return;
        if (event.target instanceof HTMLElement && event.target.closest('button, a, summary')) return;
        event.preventDefault();
        setRevealed(prev => ({ ...prev, [activeCard.id]: !prev[activeCard.id] }));
        return;
      }
      if (!activeCard || !isRevealed) return;
      const ratingByKey: Record<string, CardRating> = {
        '1': 'again',
        '2': 'hard',
        '3': 'good',
        '4': 'easy',
      };
      const rating = ratingByKey[key];
      if (rating) {
        event.preventDefault();
        gradeActiveCard(rating);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeCard,
    activeOpenSections.cards,
    creatingCard,
    deleteTarget,
    editing,
    gradeActiveCard,
    handleUndo,
    importingCards,
    isRevealed,
    undoSnapshot,
  ]);
  const mistakeFilterStatus = useFilterStatusAnnouncement({
    count: filteredMistakeNotes.length,
    singular: 'mistake note',
    plural: 'mistake notes',
    emptyMessage: 'No mistake notes match this filter.',
    filterKey: effectiveNoteFilter,
    enabled: activeOpenSections.notes && mistakeNotes.length > 0,
  });
  useEffect(() => {
    if (openSections !== null || !study.ready || !clock) return;
    const hasDue = due.length > 0;
    const timer = window.setTimeout(() => {
      setOpenSections(current =>
        current ?? {
          plan: initialSection === 'plan' || !hasDue,
          cards: initialSection !== 'plan' && hasDue,
          saved: false,
          notes: false,
          upcoming: false,
          suspended: false,
          ...initialOpenSections,
        },
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, [clock, due.length, initialOpenSections, initialSection, openSections, study.ready]);
  useEffect(() => {
    if (initialSection !== 'plan') return;
    const timer = window.setTimeout(() => {
      setOpenSections(current =>
        current?.plan
          ? current
          : { plan: true, cards: false, saved: false, notes: false, upcoming: false, suspended: false, ...initialOpenSections },
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, [initialOpenSections, initialSection]);
  const toggleSection = (section: StudyDeskSection) => {
    setOpenSections(current => {
      const base = current ?? activeOpenSections;
      return { ...base, [section]: !base[section] };
    });
  };
  const clearEditDraft = () => {
    setEditing(null);
    setEditFront('');
    setEditBack('');
    setEditMaskLabel('');
  };
  const cancelEdit = (cardId: string) => {
    setCardError('');
    clearEditDraft();
    window.requestAnimationFrame(() => {
      editButtonRefs.current[cardId]?.focus();
    });
  };
  const startEdit = (card: StudyItem) => {
    if (!study.ready) return;
    if (editing === card.id) {
      cancelEdit(card.id);
      return;
    }
    setCardError('');
    setCreatingCard(false);
    setImportingCards(false);
    setEditing(card.id);
    setEditFront(card.title);
    setEditBack(card.body);
    setEditMaskLabel(card.occlusion ? getActiveMaskInfo(card.occlusion).mask?.label ?? '' : '');
  };
  const saveEdit = (card: StudyItem) => {
    const trimmedFront = editFront.trim();
    const trimmedBack = editBack.trim();
    const isOcclusion = Boolean(card.occlusion);
    if (!trimmedFront || (!isOcclusion && !trimmedBack)) return;
    if (!study.ready) {
      setCardError('Could not save your card changes. Your draft was kept.');
      setCardAnnouncement('Could not save your card changes. Your draft was kept.');
      return;
    }
    const updated = card.occlusion
      ? update(card, {
          title: trimmedFront,
          body: trimmedBack,
          occlusion: {
            ...card.occlusion,
            masks: card.occlusion.masks.map((mask) => {
              if (mask.id !== card.occlusion!.activeMaskId) return mask;
              const trimmedLabel = editMaskLabel.trim().slice(0, MAX_MASK_LABEL_LENGTH);
              if (!trimmedLabel) {
                const nextMask = { ...mask };
                delete nextMask.label;
                return nextMask;
              }
              return { ...mask, label: trimmedLabel };
            }),
          },
        })
      : update(card, { title: trimmedFront, body: trimmedBack });
    if (!updated) {
      setCardError('Could not save your card changes. Your draft was kept.');
      setCardAnnouncement('Could not save your card changes. Your draft was kept.');
      return;
    }
    setCardError('');
    clearEditDraft();
    setCardAnnouncement('Saved flashcard changes.');
    window.requestAnimationFrame(() => {
      editButtonRefs.current[card.id]?.focus();
    });
  };
  const suspendCard = (card: StudyItem, wasRevealed = false) => {
    if (!study.ready) return;
    if (!update(card, { suspended: true })) {
      setCardError('Could not suspend this card. Try again.');
      setCardAnnouncement('Could not suspend this card.');
      return;
    }
    setCardError('');
    setUndoSnapshot({ card: { ...card }, wasRevealed });
    setTypedAnswerDraft({ cardId: '', text: '' });
    if (editing === card.id) {
      clearEditDraft();
    }
    setPinnedCardId(prev => (prev === card.id ? null : prev));
    setCardAnnouncement('Card suspended.');
  };
  const resumeCard = (card: StudyItem) => {
    if (!study.ready) return;
    if (!update(card, { suspended: false })) {
      setCardError('Could not resume this card. Try again.');
      setCardAnnouncement('Could not resume this card.');
      return;
    }
    setCardError('');
    if (editing === card.id) {
      clearEditDraft();
    }
    setCardAnnouncement('Card resumed.');
  };
  const requestDeleteCard = (card: StudyItem) => {
    if (!study.ready) return;
    setDeleteTarget({ kind: 'card', id: card.id, title: card.title });
  };
  const requestDeleteSaved = (item: StudyItem) => {
    if (!study.ready) return;
    setDeleteTarget({
      kind: item.kind === 'guide' ? 'guide' : 'quiz',
      id: item.id,
      title: item.title,
    });
  };
  const deleteItemType =
    deleteTarget?.kind === 'guide'
      ? 'study guide'
      : deleteTarget?.kind === 'mistake-note'
        ? 'mistake note'
        : deleteTarget?.kind === 'card'
          ? 'flashcard'
          : 'quiz';
  const examDays = clock ? daysUntilExam(plan?.examDate, clock) : null;
  const printGuide = async (id: string) => {
    setPrintId(id);
    await preloadChatMarkdown();
    window.setTimeout(() => {
      window.print();
      setPrintId(null);
    }, 50);
  };
  const exportCardsAnki = () => {
    if (!cards.length) return;
    const tsv = formatCardsAnkiTsv(cards);
    downloadTextFile(
      buildExportFilename(course, 'cards', 'tsv'),
      tsv,
      'text/tab-separated-values;charset=utf-8',
    );
    setExportStatus(
      `Exported ${cards.length} review ${cards.length === 1 ? 'card' : 'cards'} as Anki TSV.`,
    );
  };
  const exportCardsCsv = () => {
    if (!cards.length) return;
    const csv = formatCardsCsv(cards);
    downloadTextFile(
      buildExportFilename(course, 'cards', 'csv'),
      csv,
      'text/csv;charset=utf-8',
    );
    setExportStatus(
      `Exported ${cards.length} review ${cards.length === 1 ? 'card' : 'cards'} as CSV.`,
    );
  };
  const exportMistakeNotesMd = () => {
    if (!filteredMistakeNotes.length) return;
    const itemsToExport = filteredMistakeNotes.map(entry => entry.item);
    const md = formatMistakeNotesMarkdown(itemsToExport, {
      course,
      filter: effectiveNoteFilter,
    });
    downloadTextFile(
      buildExportFilename(course, 'notes', 'md', effectiveNoteFilter),
      md,
      'text/markdown;charset=utf-8',
    );
    setExportStatus(
      `Exported ${itemsToExport.length} mistake ${itemsToExport.length === 1 ? 'note' : 'notes'} as Markdown.`,
    );
  };
  const exportMistakeNotesCsv = () => {
    if (!filteredMistakeNotes.length) return;
    const itemsToExport = filteredMistakeNotes.map(entry => entry.item);
    const csv = formatMistakeNotesCsv(itemsToExport);
    downloadTextFile(
      buildExportFilename(course, 'notes', 'csv', effectiveNoteFilter),
      csv,
      'text/csv;charset=utf-8',
    );
    setExportStatus(
      `Exported ${itemsToExport.length} mistake ${itemsToExport.length === 1 ? 'note' : 'notes'} as CSV.`,
    );
  };
  const rowActionsRef = useRef({
    startEdit,
    saveEdit,
    cancelEdit,
    suspendCard,
    resumeCard,
    requestDeleteCard,
    requestDeleteSaved,
    printGuide,
    openCitation,
  });
  useIsomorphicLayoutEffect(() => {
    rowActionsRef.current = {
      startEdit,
      saveEdit,
      cancelEdit,
      suspendCard,
      resumeCard,
      requestDeleteCard,
      requestDeleteSaved,
      printGuide,
      openCitation,
    };
  });
  const handleRegisterEditButton = useCallback((cardId: string, node: HTMLButtonElement | null) => {
    if (node) editButtonRefs.current[cardId] = node;
    else delete editButtonRefs.current[cardId];
  }, []);
  const handleStartEdit = useCallback((card: StudyItem) => {
    rowActionsRef.current.startEdit(card);
  }, []);
  const handleSaveEdit = useCallback((card: StudyItem) => {
    rowActionsRef.current.saveEdit(card);
  }, []);
  const handleCancelEdit = useCallback((cardId: string) => {
    rowActionsRef.current.cancelEdit(cardId);
  }, []);
  const handleSuspendRowCard = useCallback((card: StudyItem) => {
    rowActionsRef.current.suspendCard(card, false);
  }, []);
  const handleResumeCard = useCallback((card: StudyItem) => {
    rowActionsRef.current.resumeCard(card);
  }, []);
  const handleDeleteCard = useCallback((card: StudyItem) => {
    rowActionsRef.current.requestDeleteCard(card);
  }, []);
  const handlePrintGuide = useCallback((id: string) => {
    void rowActionsRef.current.printGuide(id);
  }, []);
  const handleDeleteSaved = useCallback((item: StudyItem) => {
    rowActionsRef.current.requestDeleteSaved(item);
  }, []);
  const handleOpenCitation = useCallback<CitationDrawerContextValue['openCitation']>(
    (request, trigger) => {
      rowActionsRef.current.openCitation(request, trigger);
    },
    [],
  );
  const renderSourceLink = (
    href: string,
    rawLabel: string,
    key?: number,
    rawExcerpt?: string,
  ) => renderSourceLinkWith(href, rawLabel, openCitation, key, rawExcerpt);
  const sources = (item: StudyItem) => renderStudyItemSources(item, openCitation);
  const answerId = `${cardAnswerIdPrefix}-active`;
  const activeCardSources = activeCard ? sources(activeCard) : undefined;
  const documentsById = useMemo(
    () => new Map(documents.map((doc) => [doc.id, doc])),
    [documents],
  );
  const activeOcclusionMask = activeCard?.occlusion
    ? getActiveMaskInfo(activeCard.occlusion)
    : null;
  const activeOcclusionDocTitle = activeCard?.occlusion
    ? documentsById.get(activeCard.occlusion.documentId)?.title
    : undefined;

  return (
    <section className={`${styles.desk} ${printId ? styles.printing : ''}`} aria-label="Study desk">
      <h2 className={styles.deskHeading}>Study desk</h2>
      {!study.ready && (
        <div
          className={study.retryableError ? styles.storageErrorRow : styles.storageLoadingRow}
          role={study.retryableError ? 'alert' : 'status'}
          aria-live={study.retryableError ? undefined : 'polite'}
        >
          <span>{study.status || 'Loading study storage…'}</span>
          {study.retryableError && (
            <button
              type="button"
              className={styles.storageRetryBtn}
              onClick={() => {
                setPlanError('');
                setCardError('');
                setNoteSaveError('');
                study.retry();
              }}
            >
              Retry
            </button>
          )}
        </div>
      )}
      {dueQuestionCount > 0 && onStartSpacedReview && (
        <section className={styles.dueQuestionsSection} aria-labelledby={dueQuestionsHeadingId}>
          <div className={styles.dueQuestionsHeader}>
            <h3 id={dueQuestionsHeadingId} className={styles.dueQuestionsHeading}>
              Due practice questions
            </h3>
            <p className={styles.dueQuestionsSummary}>
              {dueQuestionCount} practice {dueQuestionCount === 1 ? 'question' : 'questions'} due for spaced review.
            </p>
          </div>
          <div className={styles.batchRow}>
            <div className={styles.batchGroup}>
              <span className={styles.batchLabel}>Batch size</span>
              <div
                className={styles.batchControl}
                role="group"
                aria-label="Due practice questions batch size"
              >
                {REVIEW_BATCH_SIZES.map((size) => (
                  <button
                    key={size}
                    type="button"
                    className={styles.batchOption}
                    aria-pressed={batchSize === size}
                    disabled={spacedReviewBusy}
                    onClick={() => setBatchSize(size)}
                  >
                    {size}
                  </button>
                ))}
              </div>
            </div>
            <button
              type="button"
              className={styles.dueQuestionsLaunch}
              disabled={spacedReviewBusy}
              onClick={() => onStartSpacedReview(batchSize)}
            >
              {spacedReviewBusy
                ? 'Starting…'
                : `Start due questions (${dueQuestionCount > batchSize ? `${batchSize} of ${dueQuestionCount}` : dueQuestionCount})`}
            </button>
          </div>
        </section>
      )}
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
            {!study.ready && !study.retryableError && (
              <div className={styles.storageLoadingRow} role="status" aria-live="polite">
                <span>{study.status || 'Loading study plan…'}</span>
              </div>
            )}
            {planError && (
              <div className={styles.storageErrorRow} role="alert">
                <span>{planError}</span>
                <button
                  type="button"
                  className={styles.storageRetryBtn}
                  onClick={() => {
                    setPlanError('');
                    study.retry();
                  }}
                >
                  Retry
                </button>
              </div>
            )}
            <label>
              Exam date
              <input
                type="date"
                value={!study.ready && draftExamDate !== null ? draftExamDate : (plan?.examDate || '')}
                disabled={!study.ready && study.retryableError}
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
                disabled={!study.ready}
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
                        disabled={!study.ready}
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
            <button type="button" disabled={!study.ready} onClick={() => setPlan({ completed: [] })}>Reset plan</button>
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
            <span>Review flashcards · {due.length} due</span>
            <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
          </summary>
          <div className={styles.disclosureBody}>
            <StatusAnnouncer className="sr-only" message={cardAnnouncement} />
            {cardError && (
              <div className={styles.storageErrorRow} role="alert">
                <span>{cardError}</span>
                <button
                  type="button"
                  className={styles.storageRetryBtn}
                  onClick={() => {
                    setCardError('');
                    study.retry();
                  }}
                >
                  Retry
                </button>
              </div>
            )}
            <div className={styles.exportBar} role="group" aria-label="Export and import review flashcards">
              <button
                type="button"
                className={styles.exportBtn}
                disabled={cards.length === 0}
                onClick={exportCardsAnki}
              >
                Export Anki (.tsv)
              </button>
              <button
                type="button"
                className={styles.exportBtn}
                disabled={cards.length === 0}
                onClick={exportCardsCsv}
              >
                Export CSV (.csv)
              </button>
              <button
                ref={importCardsButtonRef}
                type="button"
                className={`${styles.exportBtn} ${importingCards ? styles.importToggleActive : ''}`}
                aria-expanded={importingCards}
                disabled={!study.ready && !importingCards}
                onClick={() => {
                  if (importingCards) {
                    cancelImportCards();
                  } else {
                    openImportCards();
                  }
                }}
              >
                <Upload size={15} aria-hidden="true" />
                <span>Import cards</span>
              </button>
            </div>
            <div className={styles.cardWorkspace}>
              <div className={styles.cardToolbar}>
                <span className={styles.cardCounter}>
                  {due.length > 0 ? `Flashcard 1 of ${due.length}` : 'No flashcards due right now.'}
                </span>
                <div className={styles.cardToolbarActions}>
                  <button
                    type="button"
                    className={styles.toolbarBtn}
                    aria-pressed={typeAnswerMode}
                    onClick={() => {
                      const next = !typeAnswerMode;
                      saveTypeAnswerMode(next);
                      setCardAnnouncement(
                        next ? 'Type answer mode enabled.' : 'Type answer mode disabled.',
                      );
                    }}
                  >
                    <Keyboard size={14} aria-hidden="true" />
                    Type answer
                  </button>
                  <button
                    type="button"
                    className={styles.toolbarBtn}
                    disabled={!undoSnapshot || !study.ready}
                    aria-keyshortcuts="z"
                    onClick={handleUndo}
                  >
                    Undo (Z)
                  </button>
                  {activeCard && (
                    <>
                      <button
                        ref={(node) => {
                          if (node) editButtonRefs.current[activeCard.id] = node;
                          else delete editButtonRefs.current[activeCard.id];
                        }}
                        type="button"
                        className={styles.toolbarBtn}
                        aria-expanded={editing === activeCard.id}
                        disabled={!study.ready}
                        onClick={() => startEdit(activeCard)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className={styles.toolbarBtn}
                        disabled={!study.ready}
                        onClick={() => suspendCard(activeCard, isRevealed)}
                      >
                        Suspend
                      </button>
                      <button
                        type="button"
                        className={styles.toolbarBtnDanger}
                        disabled={!study.ready}
                        onClick={() => requestDeleteCard(activeCard)}
                      >
                        Delete
                      </button>
                    </>
                  )}
                  <button
                    ref={newCardButtonRef}
                    type="button"
                    className={styles.newCardBtn}
                    aria-expanded={creatingCard}
                    disabled={!study.ready && !creatingCard}
                    onClick={() => {
                      if (creatingCard) {
                        cancelNewCard();
                      } else {
                        setCardError('');
                        setImportingCards(false);
                        clearEditDraft();
                        setCreatingCard(true);
                      }
                    }}
                  >
                    + New card
                  </button>
                </div>
              </div>

              {importingCards && (
                <section
                  className={styles.importPanel}
                  data-card-importer="true"
                  aria-label="Import flashcards"
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelImportCards();
                    }
                  }}
                >
                  <div className={styles.importSourceRow}>
                    <div className={styles.importFileGroup}>
                      <label className={styles.importFilePicker} htmlFor={`${cardImporterIdPrefix}-file`}>
                        <FolderOpen size={16} aria-hidden="true" />
                        <span>Choose .tsv, .csv, or .txt file</span>
                        <input
                          ref={importFileInputRef}
                          id={`${cardImporterIdPrefix}-file`}
                          type="file"
                          accept=".tsv,.csv,.txt,text/tab-separated-values,text/csv,text/plain"
                          className="sr-only"
                          onChange={handleImportFileChange}
                        />
                      </label>
                      {importFileName && (
                        <span className={styles.importFileChip}>
                          <FileText size={14} aria-hidden="true" />
                          <span className={styles.importFileName}>{importFileName}</span>
                        </span>
                      )}
                    </div>

                    <div className={styles.importControlsGroup}>
                      <div className={styles.importInlineField}>
                        <label
                          className={styles.importInlineLabel}
                          htmlFor={`${cardImporterIdPrefix}-delimiter`}
                        >
                          Delimiter
                        </label>
                        <select
                          id={`${cardImporterIdPrefix}-delimiter`}
                          className={styles.importSelect}
                          value={importDelimiter}
                          onChange={(event) => {
                            setImportDelimiter(event.target.value as ImportDelimiter);
                            setImportColumnOverride(null);
                          }}
                        >
                          <option value="auto">
                            {importText.trim()
                              ? `Auto (${delimiterLabel(importPreview.delimiter)} detected)`
                              : 'Auto'}
                          </option>
                          <option value={'\t'}>Tab (\t)</option>
                          <option value=",">Comma (,)</option>
                          <option value=";">Semicolon (;)</option>
                        </select>
                      </div>

                      <label
                        className={styles.importCheckboxLabel}
                        htmlFor={`${cardImporterIdPrefix}-skip-dups`}
                      >
                        <input
                          id={`${cardImporterIdPrefix}-skip-dups`}
                          type="checkbox"
                          className={styles.importCheckbox}
                          checked={skipDuplicateFronts}
                          onChange={(event) => setSkipDuplicateFronts(event.target.checked)}
                        />
                        <span>
                          {importPreview.duplicateCount > 0
                            ? `Skip duplicate fronts (${importPreview.duplicateCount} found)`
                            : 'Skip duplicate fronts'}
                        </span>
                      </label>
                    </div>
                  </div>

                  {importFileError && (
                    <div className={styles.importAlertRow} role="alert">
                      {importFileError}
                    </div>
                  )}

                  {importPreview.columnCount >= 2 && (
                    <div className={styles.importMappingRow} aria-label="Column mapping">
                      <div className={styles.importInlineField}>
                        <label
                          className={styles.importInlineLabel}
                          htmlFor={`${cardImporterIdPrefix}-col-front`}
                        >
                          Front column
                        </label>
                        <select
                          id={`${cardImporterIdPrefix}-col-front`}
                          className={styles.importSelect}
                          value={importPreview.mapping.front}
                          onChange={(event) => {
                            const nextFront = Number(event.target.value);
                            setImportColumnOverride((prev) => ({
                              ...prev,
                              front: nextFront,
                            }));
                          }}
                        >
                          {importPreview.headers.map((header, index) => (
                            <option key={`front-${index}`} value={index}>
                              {header}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className={styles.importInlineField}>
                        <label
                          className={styles.importInlineLabel}
                          htmlFor={`${cardImporterIdPrefix}-col-back`}
                        >
                          Back column
                        </label>
                        <select
                          id={`${cardImporterIdPrefix}-col-back`}
                          className={styles.importSelect}
                          value={importPreview.mapping.back}
                          onChange={(event) => {
                            const nextBack = Number(event.target.value);
                            setImportColumnOverride((prev) => ({
                              ...prev,
                              back: nextBack,
                            }));
                          }}
                        >
                          {importPreview.headers.map((header, index) => (
                            <option key={`back-${index}`} value={index}>
                              {header}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className={styles.importInlineField}>
                        <label
                          className={styles.importInlineLabel}
                          htmlFor={`${cardImporterIdPrefix}-col-objectives`}
                        >
                          Objectives column
                        </label>
                        <select
                          id={`${cardImporterIdPrefix}-col-objectives`}
                          className={styles.importSelect}
                          value={importPreview.mapping.objectives === null ? '' : String(importPreview.mapping.objectives)}
                          onChange={(event) => {
                            const val = event.target.value;
                            setImportColumnOverride((prev) => ({
                              ...prev,
                              objectives: val === '' ? null : Number(val),
                            }));
                          }}
                        >
                          <option value="">None</option>
                          {importPreview.headers.map((header, index) => (
                            <option key={`obj-${index}`} value={index}>
                              {header}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  )}

                  <div className={styles.importPasteSection}>
                    <label
                      className={styles.importPasteLabel}
                      htmlFor={`${cardImporterIdPrefix}-paste`}
                    >
                      Or paste cards (Front and Back per line)
                    </label>
                    <textarea
                      id={`${cardImporterIdPrefix}-paste`}
                      className={styles.importTextarea}
                      rows={4}
                      spellCheck={false}
                      value={importText}
                      onChange={(event) => {
                        setImportText(event.target.value);
                        setImportFileError('');
                      }}
                      placeholder={'Vancomycin loading dose\t25–30 mg/kg ABW for serious MRSA infections\tPK-04\nSteady-state rule\tReached in 4 to 5 half-lives\tPK-02'}
                    />
                  </div>

                  {importText.trim().length > 0 && (
                    <div className={styles.importSummaryBar} role="status" aria-live="polite">
                      <p className={styles.importSummaryText}>
                        {(() => {
                          const parts: string[] = [
                            `${importPreview.importableRows.length} ready to import`,
                          ];
                          if (importPreview.skippedDuplicateCount > 0) {
                            parts.push(
                              `${importPreview.skippedDuplicateCount} ${importPreview.skippedDuplicateCount === 1 ? 'duplicate' : 'duplicates'} skipped`,
                            );
                          }
                          if (importPreview.missingBackCount > 0) {
                            parts.push(
                              `${importPreview.missingBackCount} ${importPreview.missingBackCount === 1 ? 'row' : 'rows'} missing back`,
                            );
                          }
                          if (importPreview.missingFrontCount > 0) {
                            parts.push(
                              `${importPreview.missingFrontCount} ${importPreview.missingFrontCount === 1 ? 'row' : 'rows'} missing front`,
                            );
                          }
                          if (importPreview.exceedsMaxCards) {
                            parts.push(
                              `capped at ${MAX_IMPORT_CARDS} per batch (${importPreview.truncatedReadyCount} more not included)`,
                            );
                          }
                          return parts.join(' · ');
                        })()}
                      </p>
                      <span className={styles.importSummaryTag}>
                        {importPreview.importableRows.length > 0
                          ? importPreview.exceedsMaxCards
                            ? `Capped at ${MAX_IMPORT_CARDS}`
                            : 'Validated'
                          : 'No valid rows'}
                      </span>
                    </div>
                  )}

                  {importPreview.rows.length > 0 && (
                    <div className={styles.importPreviewSection}>
                      <div className={styles.importPreviewHeader}>
                        <h3 className={styles.importPreviewTitle}>Preview · first 5 rows</h3>
                        <span className={styles.importPreviewCount}>
                          Showing {Math.min(5, importPreview.rows.length)} of {importPreview.rows.length}
                        </span>
                      </div>
                      <div className={styles.importTableWrap}>
                        <table className={styles.importTable}>
                          <thead>
                            <tr>
                              <th scope="col">Front</th>
                              <th scope="col">Back</th>
                              <th scope="col">Objectives</th>
                              <th scope="col" className={styles.importStatusCol}>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {importPreview.rows.slice(0, 5).map((row) => (
                              <tr key={row.rowNumber}>
                                <td className={styles.importCellFront}>
                                  {row.front || '—'}
                                </td>
                                <td className={styles.importCellBack}>
                                  {row.back || '—'}
                                </td>
                                <td className={styles.importCellObjectives}>
                                  {row.objectiveIds.length > 0 ? row.objectiveIds.join(', ') : '—'}
                                </td>
                                <td className={styles.importStatusCol}>
                                  {row.status === 'ready' ? (
                                    <span className={`${styles.importBadge} ${styles.importBadgeReady}`}>
                                      Ready
                                    </span>
                                  ) : row.status === 'duplicate' ? (
                                    <span className={`${styles.importBadge} ${styles.importBadgeDuplicate}`}>
                                      Duplicate
                                    </span>
                                  ) : (
                                    <span className={`${styles.importBadge} ${styles.importBadgeInvalid}`}>
                                      {row.invalidReason === 'missing-front' ? 'Missing front' : 'Missing back'}
                                    </span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  <div className={styles.importFooter}>
                    <button type="button" onClick={cancelImportCards}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={styles.cardPrimaryBtn}
                      disabled={!study.ready || importPreview.importableRows.length === 0}
                      onClick={handleImportCards}
                    >
                      {importPreview.importableRows.length > 0
                        ? `Import ${importPreview.importableRows.length} ${importPreview.importableRows.length === 1 ? 'card' : 'cards'}`
                        : 'Import cards'}
                    </button>
                  </div>
                </section>
              )}

              {creatingCard && (
                <div className={styles.cardComposer} data-card-composer="true">
                  <div
                    className={styles.composerModeSwitch}
                    role="group"
                    aria-label="New flashcard type"
                  >
                    <button
                      type="button"
                      className={styles.composerModeBtn}
                      aria-pressed={newCardMode === 'text'}
                      onClick={() => setNewCardMode('text')}
                    >
                      Text card
                    </button>
                    <button
                      type="button"
                      className={styles.composerModeBtn}
                      aria-pressed={newCardMode === 'occlusion'}
                      onClick={() => setNewCardMode('occlusion')}
                    >
                      Slide occlusion
                    </button>
                  </div>

                  {newCardMode === 'text' ? (
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        handleCreateCard();
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          cancelNewCard();
                        }
                      }}
                    >
                      <label htmlFor={`${cardComposerIdPrefix}-front`}>
                        Front
                        <input
                          id={`${cardComposerIdPrefix}-front`}
                          type="text"
                          autoFocus
                          value={newCardFront}
                          onChange={e => {
                            setNewCardFront(e.target.value);
                            setSavedPrimaryDraft(null);
                          }}
                          placeholder="Prompt or question"
                        />
                      </label>
                      <label htmlFor={`${cardComposerIdPrefix}-back`}>
                        Back
                        <textarea
                          id={`${cardComposerIdPrefix}-back`}
                          rows={3}
                          value={newCardBack}
                          onChange={e => {
                            setNewCardBack(e.target.value);
                            setSavedPrimaryDraft(null);
                          }}
                          placeholder="Answer or key rule"
                        />
                      </label>
                      <div className={styles.composerFooter}>
                        <label
                          className={styles.composerCheckbox}
                          htmlFor={`${cardComposerIdPrefix}-reversed`}
                        >
                          <input
                            id={`${cardComposerIdPrefix}-reversed`}
                            type="checkbox"
                            checked={createReversedCard}
                            onChange={e => {
                              setCreateReversedCard(e.target.checked);
                              if (!e.target.checked) setSavedPrimaryDraft(null);
                            }}
                          />
                          <span>Also create reversed card (Back → Front)</span>
                        </label>
                        <div className={styles.actions}>
                          <button
                            type="submit"
                            className={styles.cardPrimaryBtn}
                            disabled={!study.ready || !newCardFront.trim() || !newCardBack.trim()}
                          >
                            Save card
                          </button>
                          <button type="button" onClick={cancelNewCard}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    </form>
                  ) : (
                    <OcclusionComposer
                      course={course}
                      documents={documents}
                      saveDisabled={!study.ready}
                      onSaveCards={handleSaveOcclusionCards}
                      onCancel={cancelNewCard}
                    />
                  )}
                </div>
              )}

              {activeOpenSections.cards && activeCard && (
                <div className={styles.cardStage}>
                  <article className={styles.activeCard}>
                    {activeCard.occlusion ? (
                      <>
                        <div className={styles.occlusionCardHeader}>
                          <p className={styles.cardPrompt}>
                            <ChatMarkdown text={activeCard.title} citations={itemCitations(activeCard)} inline />
                          </p>
                          {activeCardSources && activeCardSources.length > 0 && (
                            <div className={styles.occlusionCardSource}>{activeCardSources[0]}</div>
                          )}
                        </div>
                        <ActiveOcclusionSlide
                          course={course}
                          card={activeCard}
                          occlusion={activeCard.occlusion}
                          revealed={isRevealed}
                          documentTitle={activeOcclusionDocTitle}
                        />
                        {isRevealed && (
                          <div id={answerId}>
                            {(activeCardDiff || activeOcclusionMask?.mask?.label || activeCard.body.trim() || (activeCardSources && activeCardSources.length > 1)) && (
                              <div className={styles.cardDivider} />
                            )}
                            {activeCardDiff && (
                              <div
                                className={styles.diffPanel}
                                role="region"
                                aria-label="Typed answer comparison"
                              >
                                <div className={styles.diffHeader}>
                                  <span className={styles.diffTitle}>Check differences</span>
                                  <span
                                    className={
                                      activeCardDiff.exactMatch
                                        ? styles.diffBadgeExact
                                        : styles.diffBadgeMismatch
                                    }
                                  >
                                    {activeCardDiff.exactMatch ? 'Exact match' : 'Differences found'}
                                  </span>
                                </div>
                                <div className={styles.diffGrid}>
                                  <div className={styles.diffRow}>
                                    <span className={styles.diffRowLabel}>Your answer</span>
                                    <p className={styles.diffRowValue}>
                                      {activeCardDiff.typedSegments.map((seg, idx) =>
                                        seg.kind === 'extra' ? (
                                          <del key={idx} className={styles.diffExtra}>
                                            {seg.text}
                                          </del>
                                        ) : (
                                          <span key={idx} className={styles.diffMatch}>
                                            {seg.text}
                                          </span>
                                        ),
                                      )}
                                    </p>
                                  </div>
                                  <div className={styles.diffRow}>
                                    <span className={styles.diffRowLabel}>Expected</span>
                                    <p className={styles.diffRowValue}>
                                      {activeCardDiff.expectedSegments.map((seg, idx) =>
                                        seg.kind === 'missing' ? (
                                          <ins key={idx} className={styles.diffMissing}>
                                            {seg.text}
                                          </ins>
                                        ) : (
                                          <span key={idx}>{seg.text}</span>
                                        ),
                                      )}
                                    </p>
                                  </div>
                                </div>
                              </div>
                            )}
                            {activeOcclusionMask?.mask?.label && (
                              <div className={styles.occlusionMaskAnswer}>
                                <span className={styles.occlusionMaskBadge}>{activeOcclusionMask.index}</span>
                                <span>{activeOcclusionMask.mask.label}</span>
                              </div>
                            )}
                            {activeCard.body.trim() && activeCard.body.trim() !== activeOcclusionMask?.mask?.label?.trim() && (
                              <ChatMarkdown
                                text={activeCard.body}
                                citations={itemCitations(activeCard)}
                                className={`${styles.cardAnswer} chat-markdown`}
                              />
                            )}
                            {activeCardSources && activeCardSources.length > 0 && (
                              <div className={styles.links}>{activeCardSources}</div>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <p className={styles.cardPrompt}>
                          <ChatMarkdown text={activeCard.title} citations={itemCitations(activeCard)} inline />
                        </p>
                        {isRevealed && (
                          <div id={answerId}>
                            <div className={styles.cardDivider} />
                            {activeCardDiff && (
                              <div
                                className={styles.diffPanel}
                                role="region"
                                aria-label="Typed answer comparison"
                              >
                                <div className={styles.diffHeader}>
                                  <span className={styles.diffTitle}>Check differences</span>
                                  <span
                                    className={
                                      activeCardDiff.exactMatch
                                        ? styles.diffBadgeExact
                                        : styles.diffBadgeMismatch
                                    }
                                  >
                                    {activeCardDiff.exactMatch ? 'Exact match' : 'Differences found'}
                                  </span>
                                </div>
                                <div className={styles.diffGrid}>
                                  <div className={styles.diffRow}>
                                    <span className={styles.diffRowLabel}>Your answer</span>
                                    <p className={styles.diffRowValue}>
                                      {activeCardDiff.typedSegments.map((seg, idx) =>
                                        seg.kind === 'extra' ? (
                                          <del key={idx} className={styles.diffExtra}>
                                            {seg.text}
                                          </del>
                                        ) : (
                                          <span key={idx} className={styles.diffMatch}>
                                            {seg.text}
                                          </span>
                                        ),
                                      )}
                                    </p>
                                  </div>
                                  <div className={styles.diffRow}>
                                    <span className={styles.diffRowLabel}>Expected</span>
                                    <p className={styles.diffRowValue}>
                                      {activeCardDiff.expectedSegments.map((seg, idx) =>
                                        seg.kind === 'missing' ? (
                                          <ins key={idx} className={styles.diffMissing}>
                                            {seg.text}
                                          </ins>
                                        ) : (
                                          <span key={idx}>{seg.text}</span>
                                        ),
                                      )}
                                    </p>
                                  </div>
                                </div>
                              </div>
                            )}
                            <ChatMarkdown
                              text={activeCard.body}
                              citations={itemCitations(activeCard)}
                              className={`${styles.cardAnswer} chat-markdown`}
                            />
                            {activeCardSources && activeCardSources.length > 0 && (
                              <div className={styles.links}>{activeCardSources}</div>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </article>

                  {!isRevealed ? (
                    <div className={styles.revealStage}>
                      {typeAnswerMode && canTypeAnswer && (
                        <div className={styles.typeAnswerRow}>
                          <label
                            className={styles.typeAnswerLabel}
                            htmlFor={`${cardAnswerIdPrefix}-type-input`}
                          >
                            Type your answer
                          </label>
                          <input
                            id={`${cardAnswerIdPrefix}-type-input`}
                            type="text"
                            className={styles.typeAnswerInput}
                            value={typedAnswer}
                            autoComplete="off"
                            spellCheck={false}
                            placeholder="Type your answer and press Enter to check…"
                            onChange={e =>
                              setTypedAnswerDraft({
                                cardId: activeCard.id,
                                text: e.target.value,
                              })
                            }
                            onKeyDown={event => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                setRevealed(prev => ({ ...prev, [activeCard.id]: true }));
                              }
                            }}
                          />
                        </div>
                      )}
                      <div className={styles.revealRow}>
                        <button
                          type="button"
                          className={styles.revealBtn}
                          aria-expanded={isRevealed}
                          aria-controls={isRevealed ? answerId : undefined}
                          aria-keyshortcuts="Space"
                          onClick={() =>
                            setRevealed(prev => ({ ...prev, [activeCard.id]: !prev[activeCard.id] }))
                          }
                        >
                          Reveal answer
                        </button>
                      </div>
                    </div>
                  ) : activeCardPreviews ? (
                    <div
                      className={styles.ratingBar}
                      role="group"
                      aria-label="Recall grading options"
                    >
                      <button
                        type="button"
                        className={`${styles.ratingBtn} ${styles.ratingAgain}`}
                        aria-keyshortcuts="1"
                        disabled={!study.ready}
                        onClick={() => gradeActiveCard('again')}
                      >
                        <span className={styles.ratingLeft}>
                          <kbd className={styles.ratingKey}>1</kbd>
                          <span className={styles.ratingLabel}>Again</span>
                        </span>
                        <span className={styles.ratingInterval}>{activeCardPreviews.again.preview}</span>
                      </button>
                      <button
                        type="button"
                        className={`${styles.ratingBtn} ${styles.ratingHard}`}
                        aria-keyshortcuts="2"
                        disabled={!study.ready}
                        onClick={() => gradeActiveCard('hard')}
                      >
                        <span className={styles.ratingLeft}>
                          <kbd className={styles.ratingKey}>2</kbd>
                          <span className={styles.ratingLabel}>Hard</span>
                        </span>
                        <span className={styles.ratingInterval}>{activeCardPreviews.hard.preview}</span>
                      </button>
                      <button
                        type="button"
                        className={`${styles.ratingBtn} ${styles.ratingGood}`}
                        aria-keyshortcuts="3"
                        disabled={!study.ready}
                        onClick={() => gradeActiveCard('good')}
                      >
                        <span className={styles.ratingLeft}>
                          <kbd className={styles.ratingKey}>3</kbd>
                          <span className={styles.ratingLabel}>Good</span>
                        </span>
                        <span className={styles.ratingInterval}>{activeCardPreviews.good.preview}</span>
                      </button>
                      <button
                        type="button"
                        className={`${styles.ratingBtn} ${styles.ratingEasy}`}
                        aria-keyshortcuts="4"
                        disabled={!study.ready}
                        onClick={() => gradeActiveCard('easy')}
                      >
                        <span className={styles.ratingLeft}>
                          <kbd className={styles.ratingKey}>4</kbd>
                          <span className={styles.ratingLabel}>Easy</span>
                        </span>
                        <span className={styles.ratingInterval}>{activeCardPreviews.easy.preview}</span>
                      </button>
                    </div>
                  ) : null}

                  <p className={styles.shortcutHint}>
                    Space to flip · 1–4 to grade · Z to undo
                  </p>

                  {editing === activeCard.id && (
                    <CardInlineEditor
                      idPrefix={`${cardEditorIdPrefix}-active`}
                      front={editFront}
                      back={editBack}
                      maskLabel={activeCard.occlusion ? editMaskLabel : undefined}
                      onFrontChange={setEditFront}
                      onBackChange={setEditBack}
                      onMaskLabelChange={activeCard.occlusion ? setEditMaskLabel : undefined}
                      onSave={() => saveEdit(activeCard)}
                      onCancel={() => cancelEdit(activeCard.id)}
                      saveDisabled={!study.ready}
                      allowEmptyBack={Boolean(activeCard.occlusion)}
                    />
                  )}
                </div>
              )}
            </div>

            <details className={styles.subDisclosure} open={activeOpenSections.upcoming}>
              <summary
                onClick={(event) => {
                  event.preventDefault();
                  toggleSection('upcoming');
                }}
              >
                Upcoming cards · {future.length}
              </summary>
              {activeOpenSections.cards && activeOpenSections.upcoming && future.length > 0 && (
                <div className={styles.queueList}>
                  {future.map((card, index) => {
                    const isEditingCard = editing === card.id;
                    return (
                      <UpcomingCardRow
                        key={card.id}
                        card={card}
                        index={index}
                        cardEditorIdPrefix={cardEditorIdPrefix}
                        isEditing={isEditingCard}
                        editFront={isEditingCard ? editFront : ''}
                        editBack={isEditingCard ? editBack : ''}
                        editMaskLabel={isEditingCard ? editMaskLabel : ''}
                        studyReady={study.ready}
                        onRegisterEditButton={handleRegisterEditButton}
                        onStartEdit={handleStartEdit}
                        onSuspend={handleSuspendRowCard}
                        onDelete={handleDeleteCard}
                        onEditFrontChange={setEditFront}
                        onEditBackChange={setEditBack}
                        onEditMaskLabelChange={setEditMaskLabel}
                        onSaveEdit={handleSaveEdit}
                        onCancelEdit={handleCancelEdit}
                        onOpenCitation={handleOpenCitation}
                      />
                    );
                  })}
                </div>
              )}
            </details>
            <details className={styles.subDisclosure} open={activeOpenSections.suspended}>
              <summary
                onClick={(event) => {
                  event.preventDefault();
                  toggleSection('suspended');
                }}
              >
                Suspended cards · {suspended.length}
              </summary>
              {activeOpenSections.cards && activeOpenSections.suspended && suspended.length > 0 && (
                <div className={styles.queueList}>
                  {suspended.map((card, index) => {
                    const isEditingCard = editing === card.id;
                    return (
                      <SuspendedCardRow
                        key={card.id}
                        card={card}
                        index={index}
                        cardEditorIdPrefix={cardEditorIdPrefix}
                        isEditing={isEditingCard}
                        editFront={isEditingCard ? editFront : ''}
                        editBack={isEditingCard ? editBack : ''}
                        editMaskLabel={isEditingCard ? editMaskLabel : ''}
                        studyReady={study.ready}
                        onRegisterEditButton={handleRegisterEditButton}
                        onStartEdit={handleStartEdit}
                        onResume={handleResumeCard}
                        onDelete={handleDeleteCard}
                        onEditFrontChange={setEditFront}
                        onEditBackChange={setEditBack}
                        onEditMaskLabelChange={setEditMaskLabel}
                        onSaveEdit={handleSaveEdit}
                        onCancelEdit={handleCancelEdit}
                        onOpenCitation={handleOpenCitation}
                      />
                    );
                  })}
                </div>
              )}
            </details>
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
          {activeOpenSections.saved && (
            <div className={styles.disclosureBody}>
              {!saved.length && <p>Saved guides and quizzes will appear here.</p>}
              {saved.map(i => (
                <SavedGuideRow
                  key={i.id}
                  item={i}
                  isPrinting={printId === i.id}
                  studyReady={study.ready}
                  onPrint={handlePrintGuide}
                  onDelete={handleDeleteSaved}
                  onOpenCitation={handleOpenCitation}
                />
              ))}
            </div>
          )}
        </details>

        <details
          className={styles.disclosure}
          data-study-desk-section="mistake-notes"
          open={activeOpenSections.notes}
        >
          <summary
            className={styles.disclosureSummary}
            onClick={(event) => {
              event.preventDefault();
              toggleSection('notes');
            }}
          >
            <span>Mistake notes · {mistakeNotes.length}</span>
            <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
          </summary>
          <div className={styles.disclosureBody}>
            {!mistakeNotes.length ? (
              <p className={styles.mistakeEmpty}>
                No mistake notes yet — open Note on a missed or checked question to record what to remember.
              </p>
            ) : (
              <>
                <div className={styles.exportBar} role="group" aria-label="Export mistake notes">
                  <button
                    type="button"
                    className={styles.exportBtn}
                    disabled={filteredMistakeNotes.length === 0}
                    onClick={exportMistakeNotesMd}
                  >
                    Export Markdown (.md)
                  </button>
                  <button
                    type="button"
                    className={styles.exportBtn}
                    disabled={filteredMistakeNotes.length === 0}
                    onClick={exportMistakeNotesCsv}
                  >
                    Export CSV (.csv)
                  </button>
                </div>
                <div
                  className={styles.mistakeFilters}
                  role="group"
                  aria-label="Filter mistake notes"
                >
                  {noteFilterOptions.map(option => (
                    <button
                      key={option.value}
                      type="button"
                      className={styles.mistakeFilterChip}
                      aria-pressed={effectiveNoteFilter === option.value}
                      onClick={() => setNoteFilter(option.value)}
                    >
                      {option.label} · {option.count}
                    </button>
                  ))}
                </div>
                <FilterStatusRegion message={mistakeFilterStatus} />
                {!filteredMistakeNotes.length ? (
                  <Empty title="No mistake notes match this filter">
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => setNoteFilter(MISTAKE_FILTER_ALL)}
                    >
                      Show all notes
                    </button>
                  </Empty>
                ) : (
                  <div className={styles.mistakeList}>
                    {filteredMistakeNotes.map(entry => {
                      const miss = missesByQuestionId.get(entry.questionId);
                      const noteTitle = entry.item.title || miss?.stem || `Question ${entry.questionId}`;
                      const isEditingNote = editingNoteQuestionId === entry.questionId;
                      const entrySources =
                        sanitizeStudySources(
                          entry.item.sources && entry.item.sources.length > 0
                            ? entry.item.sources
                            : miss?.sourceHref
                              ? [{ label: miss.sourceLabel || 'Source', href: miss.sourceHref }]
                              : [],
                        ) ?? [];
                      const reviewHref =
                        resolveMistakeNoteHref(course, entry.item) ??
                        (miss
                          ? attemptLink(course, miss.attemptId, { review: true }) +
                            '&question=' +
                            encodeURIComponent(entry.questionId)
                          : undefined);
                      const updatedDate = formatNoteDate(entry.item.updatedAt);
                      const hasCustomDraftCategory =
                        Boolean(noteCategoryDraft) &&
                        !(MISTAKE_ERROR_CATEGORIES as readonly string[]).includes(noteCategoryDraft);

                      return (
                        <article
                          className={styles.mistakeEntry}
                          key={entry.canonicalId}
                          data-mistake-note={entry.canonicalId}
                        >
                          <h3 className={styles.mistakeStem}>
                            {noteTitle}
                          </h3>
                          <div className={styles.mistakeMeta}>
                            {entry.item.category?.trim() && (
                              <span className={styles.mistakeCategory}>
                                {resolveMistakeCategoryBucket(entry.item.category)}
                              </span>
                            )}
                            {updatedDate && (
                              <span className={styles.mistakeDate}>Updated {updatedDate}</span>
                            )}
                          </div>
                          {isEditingNote ? (
                            <div className={styles.mistakeEditor}>
                              <label className={styles.noteField}>
                                Error category
                                <select
                                  value={noteCategoryDraft}
                                  onChange={e => setNoteCategoryDraft(e.target.value)}
                                >
                                  <option value="">Choose a category</option>
                                  {hasCustomDraftCategory && (
                                    <option value={noteCategoryDraft}>{noteCategoryDraft}</option>
                                  )}
                                  {MISTAKE_ERROR_CATEGORIES.map(category => (
                                    <option key={category} value={category}>
                                      {category}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className={styles.noteField}>
                                My note
                                <textarea
                                  rows={3}
                                  value={noteBodyDraft}
                                  onChange={e => setNoteBodyDraft(e.target.value)}
                                  placeholder="What will you remember?"
                                />
                              </label>
                              <div className={styles.mistakeEditorActions}>
                                <button
                                  type="button"
                                  className={styles.mistakeSaveBtn}
                                  disabled={!study.ready}
                                  onClick={() => {
                                    const nextItem: StudyItem = {
                                      ...entry.item,
                                      id: entry.canonicalId,
                                      kind: 'note',
                                      title: noteTitle,
                                      category: noteCategoryDraft,
                                      body: noteBodyDraft,
                                      sources: sanitizeStudySources(
                                        entrySources.length ? entrySources : entry.item.sources,
                                      ),
                                      href: sanitizeStudyHref(reviewHref ?? entry.item.href),
                                      objectiveIds: sanitizeObjectiveIds(entry.item.objectiveIds),
                                      updatedAt: timestamp(),
                                    };
                                    if (!study.ready || !save(nextItem)) {
                                      setNoteSaveError('Could not save your mistake note. Your edits were kept.');
                                      return;
                                    }
                                    setNoteSaveError('');
                                    for (const legacyId of entry.legacyIds) {
                                      if (legacyId !== entry.canonicalId) remove(legacyId);
                                    }
                                    setEditingNoteQuestionId(null);
                                  }}
                                >
                                  Save note
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNoteSaveError('');
                                    setEditingNoteQuestionId(null);
                                  }}
                                >
                                  Cancel
                                </button>
                              </div>
                              {noteSaveError && (
                                <div className={styles.storageErrorRow} role="alert">
                                  <span>{noteSaveError}</span>
                                  <button
                                    type="button"
                                    className={styles.storageRetryBtn}
                                    onClick={() => {
                                      setNoteSaveError('');
                                      study.retry();
                                    }}
                                  >
                                    Retry
                                  </button>
                                </div>
                              )}
                            </div>
                          ) : (
                            entry.item.body.trim() && (
                              <p className={`${styles.mistakeBody} ${styles.pre}`}>
                                {entry.item.body}
                              </p>
                            )
                          )}
                          <div className={styles.mistakeFooter}>
                            {entrySources.length > 0 && (
                              <div className={styles.links}>
                                {entrySources.map((source, index) =>
                                  renderSourceLink(
                                    source.href,
                                    source.label,
                                    index,
                                    source.excerpt,
                                  ),
                                )}
                              </div>
                            )}
                            <div className={styles.mistakeActions}>
                              <button
                                type="button"
                                className={styles.mistakeAction}
                                disabled={!study.ready && !isEditingNote}
                                onClick={() => {
                                  setNoteSaveError('');
                                  if (isEditingNote) {
                                    setEditingNoteQuestionId(null);
                                  } else {
                                    setEditingNoteQuestionId(entry.questionId);
                                    setNoteCategoryDraft(entry.item.category ?? '');
                                    setNoteBodyDraft(entry.item.body ?? '');
                                  }
                                }}
                              >
                                {isEditingNote ? 'Close' : 'Edit'}
                              </button>
                              {reviewHref && (
                                <a className={styles.mistakeActionPrimary} href={reviewHref}>
                                  Review question
                                </a>
                              )}
                              <button
                                type="button"
                                className={styles.mistakeActionDanger}
                                disabled={!study.ready}
                                onClick={() =>
                                  setDeleteTarget({
                                    kind: 'mistake-note',
                                    questionId: entry.questionId,
                                    ids: entry.allIds,
                                    title: noteTitle,
                                  })
                                }
                              >
                                Delete
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </details>
      </div>
      <StatusAnnouncer message={exportStatus} srOnly />
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget ? `Delete ${deleteItemType}?` : 'Delete saved item?'}
        message={
          deleteTarget
            ? `Delete the ${deleteItemType} “${deleteTarget.title}”? This cannot be undone.`
            : ''
        }
        confirmLabel="Delete"
        confirmDisabled={!study.ready}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (!deleteTarget) return;
          if (!study.ready) {
            throw new Error('Study storage is not ready yet. Please try again.');
          }
          if (deleteTarget.kind === 'mistake-note') {
            let allRemoved = true;
            for (const id of deleteTarget.ids) {
              if (!remove(id)) allRemoved = false;
            }
            if (!allRemoved) {
              throw new Error('Could not delete this mistake note. Your note was kept.');
            }
            if (editingNoteQuestionId === deleteTarget.questionId) {
              setEditingNoteQuestionId(null);
            }
          } else {
            if (!remove(deleteTarget.id)) {
              throw new Error(`Could not delete this ${deleteItemType}. Your item was kept.`);
            }
            if (deleteTarget.kind === 'card') {
              if (editing === deleteTarget.id) {
                clearEditDraft();
              }
              setPinnedCardId(prev => (prev === deleteTarget.id ? null : prev));
              setUndoSnapshot(prev => (prev?.card.id === deleteTarget.id ? null : prev));
              setRevealed(prev => {
                if (!(deleteTarget.id in prev)) return prev;
                const next = { ...prev };
                delete next[deleteTarget.id];
                return next;
              });
              setCardAnnouncement(`Deleted flashcard: ${deleteTarget.title.slice(0, 80)}.`);
            }
          }
        }}
      />
    </section>
  );
}
