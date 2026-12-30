"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, BookOpen, CheckCircle2, Layers } from "lucide-react";
import { parseCoursePdfHref } from "@/lib/finals/links";
import { sanitizeStudySources } from "@/lib/finals/mistake-notes";
import type { StudyItem } from "@/lib/finals/study-items";
import {
  formatIntervalPreview,
  previewCardIntervals,
  scheduleSm2Card,
  type CardRating,
} from "@/lib/finals/study-plan";
import { localIsoDate, shortCourseTitle, type TodayStudyCourse } from "@/lib/finals/today-study";
import {
  filterDueUnifiedCards,
  sortUnifiedDueCards,
  unifiedCardKey,
  type UnifiedReviewOrder,
} from "@/lib/finals/unified-review";
import { ChatMarkdown } from "@/components/chat/LazyChatMarkdown";
import { StatusAnnouncer } from "@/components/ui/status-announcer";
import { useCitationDrawer } from "./citation-drawer-context";
import { cleanSourceLabel, formatCitationLabel } from "./Shared";
import { useUnifiedCards } from "./useStudy";
import styles from "./UnifiedCardReview.module.css";

type UndoSnapshot = {
  course: string;
  card: StudyItem;
  wasRevealed: boolean;
  action: "grade" | "suspend";
};

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(
    target.closest('[contenteditable="true"], [data-card-editor="true"], [role="dialog"]'),
  );
}

function itemCitations(
  item: StudyItem,
): { id: string; label: string; href: string }[] | undefined {
  const safe = sanitizeStudySources(item.sources);
  if (!safe?.length) return undefined;
  const withIds = safe
    .filter(
      (source): source is { id: string; label: string; href: string } => Boolean(source.id),
    )
    .map(({ id, label, href }) => ({ id, label, href }));
  return withIds.length ? withIds : undefined;
}

export function UnifiedCardReview({
  courses,
  signedIn,
  initialToday = "",
}: {
  courses: readonly TodayStudyCourse[];
  signedIn: boolean;
  initialToday?: string;
}) {
  const { openCitation } = useCitationDrawer();
  const answerId = useId();
  const editorIdPrefix = useId();

  const courseIds = useMemo(() => courses.map((c) => c.id), [courses]);
  const courseById = useMemo(
    () => new Map(courses.map((c) => [c.id, c])),
    [courses],
  );

  const study = useUnifiedCards(courseIds, { signedIn });
  const { cards, examDatesByCourse, saveCard, status, ready, retryableError, retry } = study;

  const [clock, setClock] = useState(0);
  const [todayIso, setTodayIso] = useState(initialToday);
  const [order, setOrder] = useState<UnifiedReviewOrder>("interleaved");
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [pinnedKey, setPinnedKey] = useState<string | null>(null);
  const [undoSnapshot, setUndoSnapshot] = useState<UndoSnapshot | null>(null);
  const [reviewedCount, setReviewedCount] = useState(0);
  const [reviewedCourses, setReviewedCourses] = useState<string[]>([]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editFront, setEditFront] = useState("");
  const [editBack, setEditBack] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const editButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const refreshClock = () => {
      const now = Date.now();
      setClock(now);
      setTodayIso(localIsoDate(now));
    };
    const initial = window.setTimeout(refreshClock, 0);
    const interval = window.setInterval(refreshClock, 60_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, []);

  const dueQueue = useMemo(() => {
    if (!clock) return [];
    const dueCards = filterDueUnifiedCards(cards, clock);
    return sortUnifiedDueCards(dueCards, order, {
      courseOrder: courseIds,
      examDatesByCourse,
      todayIso,
      pinnedKey,
    });
  }, [cards, clock, courseIds, examDatesByCourse, order, pinnedKey, todayIso]);

  const activeEntry = dueQueue[0] ?? null;
  const activeKey = activeEntry ? unifiedCardKey(activeEntry.course, activeEntry.item.id) : null;
  const isRevealed = activeKey ? Boolean(revealed[activeKey]) : false;
  const isEditing = Boolean(activeKey && editingKey === activeKey);

  const activeCardPreviews = useMemo(
    () => (activeEntry ? previewCardIntervals(activeEntry.item, clock) : null),
    [activeEntry, clock],
  );

  const dueCourseCount = useMemo(
    () => new Set(dueQueue.map((entry) => entry.course)).size,
    [dueQueue],
  );

  const sessionTotal = reviewedCount + dueQueue.length;
  const progressPercent =
    sessionTotal > 0 ? Math.min(100, Math.round((reviewedCount / sessionTotal) * 100)) : 100;

  const clearEditDraft = useCallback(() => {
    setEditingKey(null);
    setEditFront("");
    setEditBack("");
  }, []);

  const cancelEdit = useCallback(() => {
    setErrorMessage("");
    clearEditDraft();
    window.requestAnimationFrame(() => {
      editButtonRef.current?.focus();
    });
  }, [clearEditDraft]);

  const toggleEdit = useCallback(() => {
    if (!activeEntry || !activeKey || !ready) return;
    if (editingKey === activeKey) {
      cancelEdit();
      return;
    }
    setErrorMessage("");
    setEditingKey(activeKey);
    setEditFront(activeEntry.item.title);
    setEditBack(activeEntry.item.body);
  }, [activeEntry, activeKey, cancelEdit, editingKey, ready]);

  const saveEdit = useCallback(() => {
    if (!activeEntry || !ready) return;
    const trimmedFront = editFront.trim();
    const trimmedBack = editBack.trim();
    if (!trimmedFront || !trimmedBack) return;
    const ok = saveCard(activeEntry.course, {
      ...activeEntry.item,
      title: trimmedFront,
      body: trimmedBack,
      updatedAt: Date.now(),
    });
    if (!ok) {
      setErrorMessage("Could not save your card changes. Your draft was kept.");
      setAnnouncement("Could not save your card changes. Your draft was kept.");
      return;
    }
    setErrorMessage("");
    clearEditDraft();
    setAnnouncement("Saved flashcard changes.");
    window.requestAnimationFrame(() => {
      editButtonRef.current?.focus();
    });
  }, [activeEntry, clearEditDraft, editBack, editFront, ready, saveCard]);

  const gradeActiveCard = useCallback(
    (rating: CardRating) => {
      if (!activeEntry || !activeKey || !ready) return;
      const now = Date.now();
      const scheduled = scheduleSm2Card(activeEntry.item, rating, now);
      const ok = saveCard(activeEntry.course, {
        ...activeEntry.item,
        streak: scheduled.streak,
        ease: scheduled.ease,
        intervalDays: scheduled.intervalDays,
        lapses: scheduled.lapses,
        dueAt: scheduled.dueAt,
        lastReviewedAt: scheduled.lastReviewedAt,
        updatedAt: now,
      });
      if (!ok) {
        setErrorMessage("Could not save your card rating. Your progress was not updated.");
        setAnnouncement("Could not save your card rating. Your progress was not updated.");
        return;
      }
      setErrorMessage("");
      setUndoSnapshot({
        course: activeEntry.course,
        card: { ...activeEntry.item },
        wasRevealed: Boolean(revealed[activeKey]),
        action: "grade",
      });
      setReviewedCount((count) => count + 1);
      setReviewedCourses((prev) =>
        prev.includes(activeEntry.course) ? prev : [...prev, activeEntry.course],
      );
      setRevealed((prev) => {
        const next = { ...prev };
        delete next[activeKey];
        return next;
      });
      setPinnedKey((prev) => (prev === activeKey ? null : prev));
      if (editingKey === activeKey) {
        clearEditDraft();
      }
      setAnnouncement(`Graded ${rating}. Next review in ${scheduled.preview}.`);
    },
    [activeEntry, activeKey, clearEditDraft, editingKey, ready, revealed, saveCard],
  );

  const suspendActiveCard = useCallback(() => {
    if (!activeEntry || !activeKey || !ready) return;
    const ok = saveCard(activeEntry.course, {
      ...activeEntry.item,
      suspended: true,
      updatedAt: Date.now(),
    });
    if (!ok) {
      setErrorMessage("Could not suspend this card. Try again.");
      setAnnouncement("Could not suspend this card.");
      return;
    }
    setErrorMessage("");
    setUndoSnapshot({
      course: activeEntry.course,
      card: { ...activeEntry.item },
      wasRevealed: Boolean(revealed[activeKey]),
      action: "suspend",
    });
    setPinnedKey((prev) => (prev === activeKey ? null : prev));
    if (editingKey === activeKey) {
      clearEditDraft();
    }
    setAnnouncement("Card suspended.");
  }, [activeEntry, activeKey, clearEditDraft, editingKey, ready, revealed, saveCard]);

  const handleUndo = useCallback(() => {
    if (!undoSnapshot || !ready) return;
    const restoredKey = unifiedCardKey(undoSnapshot.course, undoSnapshot.card.id);
    const ok = saveCard(undoSnapshot.course, {
      ...undoSnapshot.card,
      updatedAt: Date.now(),
    });
    if (!ok) {
      setErrorMessage("Could not restore the previous card. Try again.");
      setAnnouncement("Could not restore the previous card.");
      return;
    }
    setErrorMessage("");
    setPinnedKey(restoredKey);
    setRevealed((prev) => ({ ...prev, [restoredKey]: undoSnapshot.wasRevealed }));
    if (undoSnapshot.action === "grade") {
      setReviewedCount((count) => Math.max(0, count - 1));
    }
    setUndoSnapshot(null);
    setAnnouncement("Restored previous card.");
  }, [ready, saveCard, undoSnapshot]);

  const handleOrderChange = useCallback((nextOrder: UnifiedReviewOrder) => {
    setOrder((prev) => {
      if (prev === nextOrder) return prev;
      setAnnouncement(
        nextOrder === "interleaved"
          ? "Switched queue order to interleaved."
          : "Switched queue order to by course.",
      );
      return nextOrder;
    });
  }, []);

  useEffect(() => {
    if (isEditing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (document.querySelector("dialog[open]")) return;
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;

      const key = event.key;
      if ((key === "z" || key === "Z") && !event.shiftKey) {
        if (!undoSnapshot) return;
        event.preventDefault();
        handleUndo();
        return;
      }
      if (event.ctrlKey || event.metaKey) return;
      if (key === " " || event.code === "Space") {
        if (!activeKey) return;
        if (event.target instanceof HTMLElement && event.target.closest("button, a, summary")) {
          return;
        }
        event.preventDefault();
        setRevealed((prev) => ({ ...prev, [activeKey]: !prev[activeKey] }));
        return;
      }
      if (!activeEntry || !isRevealed) return;
      const ratingByKey: Record<string, CardRating> = {
        "1": "again",
        "2": "hard",
        "3": "good",
        "4": "easy",
      };
      const rating = ratingByKey[key];
      if (rating) {
        event.preventDefault();
        gradeActiveCard(rating);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeEntry, activeKey, gradeActiveCard, handleUndo, isEditing, isRevealed, undoSnapshot]);

  const activeSources = useMemo(() => {
    if (!activeEntry) return [];
    const safe = sanitizeStudySources(activeEntry.item.sources);
    if (!safe?.length) return [];
    const seen = new Set<string>();
    return safe.filter((source) => {
      if (seen.has(source.href)) return false;
      seen.add(source.href);
      return true;
    });
  }, [activeEntry]);

  const activeCourseObj = activeEntry ? courseById.get(activeEntry.course) : undefined;
  const activeCourseLabel = activeEntry
    ? shortCourseTitle(activeCourseObj ?? { id: activeEntry.course, title: activeEntry.course })
    : "";

  const activeCardStats = useMemo(() => {
    if (!activeEntry) return "";
    const streak = Math.max(0, Math.floor(activeEntry.item.streak ?? 0));
    const intervalDays = activeEntry.item.intervalDays ?? 0;
    if (streak === 0 && intervalDays <= 0) return "New card";
    return `Interval: ${formatIntervalPreview(intervalDays)} · Streak: ${streak}`;
  }, [activeEntry]);

  const subtitleText = !ready
    ? "Loading due flashcards across courses…"
    : dueQueue.length > 0
      ? `${dueQueue.length} due across ${dueCourseCount} ${dueCourseCount === 1 ? "course" : "courses"}`
      : reviewedCount > 0
        ? `${reviewedCount} ${reviewedCount === 1 ? "card" : "cards"} reviewed this session`
        : "No flashcards due right now";

  return (
    <div className={styles.workspace}>
      <StatusAnnouncer className="sr-only" message={announcement} />

      {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Use document navigation on the deployed Vinext router. */}
      <a className={styles.backLink} href="/">
        <ArrowLeft size={16} aria-hidden="true" />
        <span>Back to library</span>
      </a>

      <section className={styles.headerRow}>
        <div className={styles.titleGroup}>
          <h1 className={styles.title}>Daily flashcard review</h1>
          <p className={styles.subtitle}>{subtitleText}</p>
        </div>

        <div className={styles.orderToggle} role="group" aria-label="Review queue order">
          <button
            type="button"
            className={styles.orderBtn}
            aria-pressed={order === "interleaved"}
            onClick={() => handleOrderChange("interleaved")}
          >
            Interleaved
          </button>
          <button
            type="button"
            className={styles.orderBtn}
            aria-pressed={order === "by-course"}
            onClick={() => handleOrderChange("by-course")}
          >
            By course
          </button>
        </div>
      </section>

      {!ready && (
        <div
          className={retryableError ? styles.errorBanner : styles.statusBanner}
          role={retryableError ? "alert" : "status"}
          aria-live={retryableError ? undefined : "polite"}
        >
          <span>{status || "Loading study storage…"}</span>
          {retryableError && (
            <button
              type="button"
              className={styles.retryBtn}
              onClick={() => {
                setErrorMessage("");
                retry();
              }}
            >
              Retry
            </button>
          )}
        </div>
      )}

      {errorMessage && (
        <div className={styles.errorBanner} role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className={styles.retryBtn}
            onClick={() => {
              setErrorMessage("");
              retry();
            }}
          >
            Retry
          </button>
        </div>
      )}

      {ready && activeEntry && activeKey ? (
        <>
          <section className={styles.progressSection} aria-label="Session progress">
            <div className={styles.progressMeta}>
              <span className={styles.counter}>
                Card {reviewedCount + 1} of {sessionTotal}
              </span>
              <div className={styles.utilityRow}>
                <button
                  type="button"
                  className={styles.utilityBtn}
                  disabled={!undoSnapshot || !ready}
                  aria-keyshortcuts="z"
                  aria-label="Undo (Z)"
                  onClick={handleUndo}
                >
                  <span>Undo</span>
                  <kbd className={styles.keycap}>Z</kbd>
                </button>
                <button
                  ref={editButtonRef}
                  type="button"
                  className={styles.utilityBtn}
                  aria-expanded={isEditing}
                  disabled={!ready}
                  onClick={toggleEdit}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className={styles.utilityBtnDanger}
                  disabled={!ready}
                  onClick={suspendActiveCard}
                >
                  Suspend
                </button>
              </div>
            </div>
            <div className={styles.progressTrack} aria-hidden="true">
              <div className={styles.progressFill} style={{ width: `${progressPercent}%` }} />
            </div>
          </section>

          <article className={styles.card}>
            <div className={styles.cardMetaRow}>
              <span className={styles.courseBadge} data-course={activeEntry.course}>
                {activeCourseLabel}
              </span>
              <span className={styles.cardStats}>{activeCardStats}</span>
            </div>

            <h2 className={styles.prompt}>
              <ChatMarkdown
                text={activeEntry.item.title}
                citations={itemCitations(activeEntry.item)}
                inline
              />
            </h2>

            {isRevealed && (
              <div id={answerId} className={styles.answerSection}>
                <hr className={styles.divider} />
                <ChatMarkdown
                  text={activeEntry.item.body}
                  citations={itemCitations(activeEntry.item)}
                  className={`${styles.answer} chat-markdown`}
                />
                {activeSources.length > 0 && (
                  <div className={styles.citationsRow}>
                    {activeSources.map((source, index) => {
                      const parsed = parseCoursePdfHref(source.href);
                      const label = formatCitationLabel(source.label, parsed?.page);
                      if (parsed) {
                        return (
                          <button
                            key={index}
                            type="button"
                            className={styles.citationButton}
                            onClick={(event) =>
                              openCitation(
                                {
                                  course: parsed.course,
                                  documentId: parsed.documentId,
                                  page: parsed.page,
                                  label: cleanSourceLabel(source.label) || label,
                                },
                                event.currentTarget,
                              )
                            }
                          >
                            <BookOpen size={15} aria-hidden="true" />
                            <span>{label}</span>
                          </button>
                        );
                      }
                      return (
                        <a
                          key={index}
                          className={styles.citationButton}
                          href={source.href}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <BookOpen size={15} aria-hidden="true" />
                          <span>{label}</span>
                        </a>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </article>

          {!isRevealed ? (
            <button
              type="button"
              className={styles.revealBtn}
              aria-expanded={false}
              aria-keyshortcuts="Space"
              onClick={() => setRevealed((prev) => ({ ...prev, [activeKey]: true }))}
            >
              <span>Reveal answer</span>
              <kbd className={styles.keycap}>Space</kbd>
            </button>
          ) : activeCardPreviews ? (
            <section className={styles.ratingBar} role="group" aria-label="Recall rating options">
              <button
                type="button"
                className={`${styles.ratingBtn} ${styles.ratingAgain}`}
                aria-keyshortcuts="1"
                disabled={!ready}
                onClick={() => gradeActiveCard("again")}
              >
                <span className={styles.ratingLeft}>
                  <kbd className={styles.keycap}>1</kbd>
                  <span className={styles.ratingLabel}>Again</span>
                </span>
                <span className={styles.ratingInterval}>{activeCardPreviews.again.preview}</span>
              </button>
              <button
                type="button"
                className={`${styles.ratingBtn} ${styles.ratingHard}`}
                aria-keyshortcuts="2"
                disabled={!ready}
                onClick={() => gradeActiveCard("hard")}
              >
                <span className={styles.ratingLeft}>
                  <kbd className={styles.keycap}>2</kbd>
                  <span className={styles.ratingLabel}>Hard</span>
                </span>
                <span className={styles.ratingInterval}>{activeCardPreviews.hard.preview}</span>
              </button>
              <button
                type="button"
                className={`${styles.ratingBtn} ${styles.ratingGood}`}
                aria-keyshortcuts="3"
                disabled={!ready}
                onClick={() => gradeActiveCard("good")}
              >
                <span className={styles.ratingLeft}>
                  <kbd className={styles.keycap}>3</kbd>
                  <span className={styles.ratingLabel}>Good</span>
                </span>
                <span className={styles.ratingInterval}>{activeCardPreviews.good.preview}</span>
              </button>
              <button
                type="button"
                className={`${styles.ratingBtn} ${styles.ratingEasy}`}
                aria-keyshortcuts="4"
                disabled={!ready}
                onClick={() => gradeActiveCard("easy")}
              >
                <span className={styles.ratingLeft}>
                  <kbd className={styles.keycap}>4</kbd>
                  <span className={styles.ratingLabel}>Easy</span>
                </span>
                <span className={styles.ratingInterval}>{activeCardPreviews.easy.preview}</span>
              </button>
            </section>
          ) : null}

          {isEditing && (
            <form
              className={styles.editorForm}
              data-card-editor="true"
              onSubmit={(event) => {
                event.preventDefault();
                saveEdit();
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelEdit();
                }
              }}
            >
              <label className={styles.editorField} htmlFor={`${editorIdPrefix}-front`}>
                Front
                <input
                  id={`${editorIdPrefix}-front`}
                  type="text"
                  autoFocus
                  value={editFront}
                  onChange={(event) => setEditFront(event.target.value)}
                />
              </label>
              <label className={styles.editorField} htmlFor={`${editorIdPrefix}-back`}>
                Back
                <textarea
                  id={`${editorIdPrefix}-back`}
                  rows={3}
                  value={editBack}
                  onChange={(event) => setEditBack(event.target.value)}
                />
              </label>
              <div className={styles.editorActions}>
                <button
                  type="submit"
                  className={styles.editorPrimaryBtn}
                  disabled={!ready || !editFront.trim() || !editBack.trim()}
                >
                  Save card
                </button>
                <button
                  type="button"
                  className={styles.editorCancelBtn}
                  onClick={cancelEdit}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          <div className={styles.footerRow}>
            <span>Space to reveal · 1–4 to grade · Z to undo</span>
            <span>{status}</span>
          </div>
        </>
      ) : ready ? (
        <section className={styles.completionCard} aria-labelledby="review-complete-title">
          <div className={styles.completionIcon} aria-hidden="true">
            {reviewedCount > 0 ? <CheckCircle2 size={24} /> : <Layers size={24} />}
          </div>
          <h2 id="review-complete-title" className={styles.completionTitle}>
            {reviewedCount > 0 ? "Session complete" : "All caught up"}
          </h2>
          <p className={styles.completionBody}>
            {reviewedCount > 0
              ? `You reviewed ${reviewedCount} ${reviewedCount === 1 ? "card" : "cards"} across ${Math.max(1, reviewedCourses.length)} ${reviewedCourses.length === 1 ? "course" : "courses"}.`
              : "No flashcards are due right now — add cards from any course Study desk or check back when your next review is scheduled."}
          </p>
          <div className={styles.completionActions}>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Use document navigation on the deployed Vinext router. */}
            <a className="button primary" href="/">
              Back to library
            </a>
            {undoSnapshot && (
              <button
                type="button"
                className="button secondary"
                aria-keyshortcuts="z"
                onClick={handleUndo}
              >
                Undo (Z)
              </button>
            )}
          </div>
        </section>
      ) : null}
    </div>
  );
}
