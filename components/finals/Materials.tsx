"use client";

import { useEffect, useId, useMemo, useState, type SubmitEvent } from "react";
import { useRouter } from "next/navigation";
import { Bookmark, ChevronDown, Download, FileText, Search, X, Sparkles } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import {
  buildMaterialTutorHref,
  shouldOpenMaterialGroup,
  type MaterialTutorMode,
} from "@/lib/finals/course-navigation";
import { countBookmarksByDocument, listPdfBookmarks } from "@/lib/finals/pdf-study";
import type { DocumentSummary, Source } from "@/lib/finals/types";
import { useCitationDrawer } from "./citation-drawer-context";
import { getData, messageFrom } from "./client";
import { useStudy } from "./useStudy";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
import {
  FilterStatusRegion,
  StatusAnnouncer,
  useFilterStatusAnnouncement,
} from "@/components/ui/status-announcer";
import { Empty, Notice, SourceLinks, sanitizeDisplaySnippet } from "./Shared";
import styles from "./Materials.module.css";

type SearchMatch = { id: string; text: string; source: Source };
const kinds: Record<string, string> = {
  slide: "Slides",
  handout: "Handout",
  assignment: "Assignment",
  "assignment-key": "Assignment key",
  reference: "Reference",
  case: "Case",
  supplement: "Study pack",
  drugs: "Drug reference",
  exam: "Practice exam",
  "exam-key": "Answer key",
  "scope-guide": "Scope guide",
  "calculation-reference": "Calculation reference",
  "study-guide": "Final exam notes",
};

function HighlightText({ text, query }: { text: string; query: string }) {
  if (!query || query.length < 2) return <>{text}</>;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(query.toLowerCase());
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + query.length)}</mark>
      {text.slice(idx + query.length)}
    </>
  );
}

const STUDY_MODES: ReadonlyArray<{ mode: MaterialTutorMode; label: string }> = [
  { mode: "ask", label: "Ask" },
  { mode: "guide", label: "Study guide" },
  { mode: "quiz", label: "Quiz me" },
  { mode: "cards", label: "Flashcards" },
  { mode: "teach", label: "Teach-back" },
];

export function StudyMenu({
  course,
  doc,
  documents,
  initialPage = "",
  initialCompare = "",
}: {
  course: string;
  doc: DocumentSummary;
  documents: DocumentSummary[];
  initialPage?: string;
  initialCompare?: string;
}) {
  const router = useRouter();
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({ placement: "bottom", align: "end" });
  const [page, setPage] = useState(initialPage);
  const [compare, setCompare] = useState(initialCompare);
  const isComparing = Boolean(compare);
  const compareOptions = documents.filter(
    (other) => other.id !== doc.id && !["exam", "exam-key", "assignment-key"].includes(other.kind),
  );

  function onSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const href = buildMaterialTutorHref({
      course,
      documentId: doc.id,
      mode: isComparing ? undefined : "ask",
      page,
      maxPages: doc.pages,
      compareDocumentId: compare || undefined,
    });
    close();
    router.push(href);
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={styles.studyTrigger}
        popoverTarget={id}
        aria-controls={id}
        aria-label={`Study ${doc.title}`}
        aria-expanded={open}
      >
        <Sparkles size={14} aria-hidden="true" /> Study
      </button>
      <div
        ref={popoverRef}
        id={id}
        popover="auto"
        className={`app-popover ${styles.studyPopover}`}
        data-placement="bottom"
        data-align="end"
        aria-label={`Study menu for ${doc.title}`}
        role="group"
      >
        <nav aria-label={`Study actions for ${doc.title}`} className={styles.studyNav}>
          <div className={styles.studyModes}>
            {STUDY_MODES.map(({ mode, label }) =>
              isComparing ? (
                <a
                  key={mode}
                  role="link"
                  aria-disabled="true"
                  className={`app-popover-item ${styles.studyModeDisabled}`}
                  onClick={(event) => event.preventDefault()}
                >
                  {label}
                </a>
              ) : (
                <a
                  key={mode}
                  className="app-popover-item"
                  href={buildMaterialTutorHref({
                    course,
                    documentId: doc.id,
                    mode,
                    page,
                    maxPages: doc.pages,
                  })}
                  onClick={close}
                >
                  {label}
                </a>
              ),
            )}
          </div>
          {isComparing && (
            <p className={styles.compareNote}>
              Comparing two PDFs opens Compare mode.
            </p>
          )}
          <hr className="app-popover-sep" />
          <form className={styles.studyForm} onSubmit={onSubmit}>
            <label>
              <span>Specific page</span>
              <input
                type="number"
                min={1}
                max={doc.pages}
                name="page"
                placeholder={`1–${doc.pages}`}
                value={page}
                onChange={(event) => setPage(event.target.value)}
              />
            </label>
            <label>
              <span>Compare with</span>
              <select
                name="compare"
                value={compare}
                onChange={(event) => setCompare(event.target.value)}
              >
                <option value="">None</option>
                {compareOptions.map((other) => (
                  <option value={other.id} key={other.id}>{other.title}</option>
                ))}
              </select>
            </label>
            <button type="submit" className="button secondary small">
              {isComparing ? "Compare in Tutor" : "Open Tutor"}
            </button>
          </form>
        </nav>
      </div>
    </>
  );
}

export function Materials({ course, documents }: { course: string; documents: DocumentSummary[] }) {
  const { openCitation, activeCitation, currentPage } = useCitationDrawer();
  const study = useStudy(course);
  const bookmarksListId = useId();
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState("all");
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(true);
  const [bookmarkAnnouncement, setBookmarkAnnouncement] = useState("");
  const [searchRetry, setSearchRetry] = useState(0);
  const [search, setSearch] = useState<{ query: string; group: string; matches: SearchMatch[]; error?: string }>();
  const bookmarks = useMemo(() => listPdfBookmarks(study.items, course), [study.items, course]);
  const bookmarkCounts = useMemo(() => countBookmarksByDocument(bookmarks), [bookmarks]);
  const effectiveBookmarkedOnly = bookmarkedOnly && bookmarks.length > 0;
  const retrySearch = () => {
    setSearch(undefined);
    setSearchRetry((count) => count + 1);
  };
  const clearSearch = () => {
    setQuery("");
    setGroupFilter("all");
    setBookmarkedOnly(false);
  };
  const normalized = query.trim().toLowerCase();
  const docs = documents.filter(
    (doc) =>
      (groupFilter === "all" || doc.group === groupFilter) &&
      (!effectiveBookmarkedOnly || (bookmarkCounts.get(doc.id) ?? 0) > 0) &&
      [doc.title, doc.group, kinds[doc.kind]].some((value) => value?.toLowerCase().includes(normalized)),
  ).sort((a, b) => {
    if (!normalized) return 0;
    const rank = (title: string) => title.toLowerCase() === normalized ? 0 : title.toLowerCase().startsWith(normalized) ? 1 : title.toLowerCase().includes(normalized) ? 2 : 3;
    return rank(a.title) - rank(b.title) || a.title.localeCompare(b.title);
  });
  const groups = [...new Set(documents.map((doc) => doc.group))].sort(
    (a, b) => Number(b === "Practice exams") - Number(a === "Practice exams"),
  );
  const shownGroups = groupFilter === "all" ? groups : groups.filter((group) => group === groupFilter);

  useEffect(() => {
    if (normalized.length < 2) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      void getData<{ matches: SearchMatch[] }>(course, { view: "materials", q: normalized, ...(groupFilter !== "all" ? { group: groupFilter } : {}) }, controller.signal)
        .then(({ matches }) => setSearch({ group: groupFilter, query: normalized, matches }))
        .catch((cause) => {
          if (!controller.signal.aborted) setSearch({ group: groupFilter, query: normalized, matches: [], error: messageFrom(cause) });
        });
    }, 230);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [course, normalized, groupFilter, searchRetry]);

  const active = search?.query === normalized && search.group === groupFilter && normalized.length >= 2 ? search : undefined;
  const pdfFilterStatus = useFilterStatusAnnouncement({
    count: docs.length,
    singular: "PDF",
    plural: "PDFs",
    emptyMessage: "No matching PDFs.",
    filterKey: `${groupFilter}:${effectiveBookmarkedOnly ? "bookmarked" : "all"}`,
    searchQuery: query,
  });
  const excerptStatusMessage =
    active && !active.error
      ? `${active.matches.length} matching course text ${active.matches.length === 1 ? "excerpt" : "excerpts"}.`
      : "";

  return (
    <div className={`workspace ${styles.materials}`}>
      <section className="panel" aria-labelledby="materials-heading">
        <div className="panel-split">
          <div>
            <h2 id="materials-heading">Course materials</h2>
            <p>Search lecture text or open any PDF directly to the cited page.</p>
          </div>
          <span className="meta-pill">{documents.length} PDFs</span>
        </div>

        <div className={styles.toolbar}>
          <div className="search-bar-wrap">
            <Search size={17} className="search-bar-icon" aria-hidden="true" />
            <label htmlFor="materials-search" className="sr-only">
              Search materials
            </label>
            <input
              id="materials-search"
              type="search"
              placeholder="Search titles and lecture text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query && (
              <button
                type="button"
                className="search-clear-btn"
                aria-label="Clear search"
                onClick={() => setQuery("")}
              >
                <X size={15} aria-hidden="true" />
              </button>
            )}
          </div>

          <label className={styles.groups}>
            <span className={styles.groupLabel}>Material group:</span>
            <select value={groupFilter} onChange={event => setGroupFilter(event.target.value)}>
              <option value="all">All materials</option>
              {groups.map(group => <option key={group} value={group}>{group}</option>)}
            </select>
          </label>
        </div>

        <FilterStatusRegion message={pdfFilterStatus} />
        <StatusAnnouncer srOnly message={bookmarkAnnouncement || excerptStatusMessage} />

        {bookmarks.length > 0 && (
          <section className={styles.bookmarksStrip} aria-label="Bookmarked pages">
            <div className={styles.bookmarksHeader}>
              <button
                type="button"
                className={styles.bookmarksToggle}
                aria-expanded={bookmarksOpen}
                aria-controls={bookmarksOpen ? bookmarksListId : undefined}
                onClick={() => setBookmarksOpen((open) => !open)}
              >
                <ChevronDown
                  size={15}
                  className={`${styles.bookmarksChevron}${bookmarksOpen ? "" : ` ${styles.bookmarksChevronCollapsed}`}`}
                  aria-hidden="true"
                />
                <span>Bookmarked pages</span>
                <span className={styles.bookmarksCountPill}>{bookmarks.length}</span>
              </button>
              <button
                type="button"
                className={`${styles.bookmarksFilterBtn}${effectiveBookmarkedOnly ? ` ${styles.bookmarksFilterBtnActive}` : ""}`}
                aria-pressed={effectiveBookmarkedOnly}
                onClick={() => setBookmarkedOnly((current) => !current)}
              >
                Bookmarked only
              </button>
            </div>
            {bookmarksOpen && (
              <div id={bookmarksListId} className={styles.bookmarkChips}>
                {bookmarks.map((bm) => {
                  const isBookmarkActive =
                    activeCitation?.course === course &&
                    activeCitation?.documentId === bm.documentId &&
                    currentPage === bm.page;
                  return (
                    <div
                      key={bm.id}
                      className={`${styles.bookmarkChip}${isBookmarkActive ? ` ${styles.bookmarkChipActive}` : ""}`}
                    >
                      <button
                        type="button"
                        className={styles.bookmarkJumpBtn}
                        onClick={(event) =>
                          openCitation(
                            {
                              course,
                              documentId: bm.documentId,
                              page: bm.page,
                              label: bm.title,
                            },
                            event.currentTarget,
                          )
                        }
                      >
                        <Bookmark size={14} fill="currentColor" aria-hidden="true" />
                        <span className={styles.bookmarkChipText}>
                          {bm.title} · p. {bm.page}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={styles.bookmarkRemoveBtn}
                        aria-label={`Remove bookmark for ${bm.title}, page ${bm.page}`}
                        title="Remove bookmark"
                        onClick={() => {
                          if (study.remove(bm.id)) {
                            setBookmarkAnnouncement(
                              `Removed bookmark for ${bm.title}, page ${bm.page}.`,
                            );
                          }
                        }}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {normalized.length >= 2 && (
          <section aria-labelledby="materials-text-heading" style={{ marginTop: "1.1rem" }}>
            <div className="panel-split">
              <h3 id="materials-text-heading">Matches in course text</h3>
              {active && !active.error && (
                <span className="count">
                  {active.matches.length} {active.matches.length === 1 ? "passage" : "passages"}
                </span>
              )}
            </div>
            {!active ? (
              <Notice>Searching course text…</Notice>
            ) : active.error ? (
              <Notice error>
                <span className="notice-layout">
                  <span>{active.error}</span>
                  <span className="notice-actions">
                    <button className="inline-action" type="button" onClick={retrySearch}>
                      Try again
                    </button>
                  </span>
                </span>
              </Notice>
            ) : active.matches.length ? (
              <div className="excerpt-cards">
                {active.matches.map((match) => (
                  <article className="excerpt-card" key={match.id}>
                    <SourceLinks course={course} sources={[match.source]} highlightQuery={normalized} />
                    <p className="excerpt">
                      <HighlightText text={sanitizeDisplaySnippet(match.text)} query={normalized} />
                    </p>
                  </article>
                ))}
              </div>
            ) : docs.length === 0 ? (
              <Empty title="No matching materials">
                <p>Try another phrase or topic.</p>
                <button type="button" className="button secondary small" onClick={clearSearch}>
                  Clear search
                </button>
              </Empty>
            ) : (
              <p className="muted" style={{ marginTop: ".5rem" }}>
                No matching excerpts in course text.
              </p>
            )}
          </section>
        )}

        {docs.length === 0 && normalized.length < 2 && (
          <Empty title="No matching document titles">
            <p>Try a lecture topic or search for a phrase inside the PDFs.</p>
            {(query || groupFilter !== "all" || effectiveBookmarkedOnly) && (
              <button type="button" className="button secondary small" onClick={clearSearch}>
                Clear search
              </button>
            )}
          </Empty>
        )}

        <div className="material-groups">
          {shownGroups.map((group) => {
            const pairExams = ["Practice exams", "Earlier practice exams", "Mock exams"].includes(group);
            const items = docs.filter((doc) => doc.group === group);
            if (!items.length) return null;
            const sorted = [...items].sort((a, b) => {
              const order = ["slide", "handout", "assignment", "assignment-key", "case", "reference", "drugs"];
              return pairExams ? a.id.localeCompare(b.id) : order.indexOf(a.kind) - order.indexOf(b.kind);
            });
            const pairs =
              pairExams
                ? sorted
                    .filter((doc) => doc.kind === "exam")
                    .map((exam) => ({
                      exam,
                      key: sorted.find((doc) => doc.kind === "exam-key" && doc.id === exam.id + "-key"),
                    }))
                : [];
            const pairedIds = new Set(pairs.flatMap(({ exam, key }) => [exam.id, ...(key ? [key.id] : [])]));
            const unpaired = pairExams ? sorted.filter((doc) => !pairedIds.has(doc.id)) : sorted;

            return (
              <details
                className="material-group"
                key={group}
                open={shouldOpenMaterialGroup({
                  searchQuery: normalized,
                  groupFilter,
                  pairExams,
                  isFirstGroup: group === groups[0],
                })}
              >
                <summary>
                  <strong>{group}</strong>
                  <span className="meta-pill">
                    {items.length} {items.length === 1 ? "PDF" : "PDFs"}
                  </span>
                  <ChevronDown size={17} className="accordion-chevron" aria-hidden="true" />
                </summary>
                <ul className="content-list">
                  {pairs.map(({ exam, key }) => {
                    const isExamActive = activeCitation?.course === course && activeCitation?.documentId === exam.id;
                    const isKeyActive = Boolean(key && activeCitation?.course === course && activeCitation?.documentId === key.id);
                    const isRowActive = isExamActive || isKeyActive;
                    const activeLabel = isKeyActive && key ? key.title : exam.title;
                    const rowBookmarkCount =
                      (bookmarkCounts.get(exam.id) ?? 0) + (key ? bookmarkCounts.get(key.id) ?? 0 : 0);
                    return (
                    <li className={`content-row material-row material-pair${isRowActive ? ` ${styles.activeRow}` : ""}`} key={exam.id}>
                      <FileText className="file-icon" size={19} aria-hidden="true" />
                      <div>
                        <strong>{exam.title}</strong>
                        {isRowActive && (
                          <div>
                            <span className={styles.activePill}>
                              {activeLabel} · p. {currentPage}
                            </span>
                          </div>
                        )}
                        <p className={styles.docMetaLine}>
                          <span>
                            Practice exam · {exam.pages} pages
                            {key ? ` · Answer key · ${key.pages} pages` : ""}
                          </span>
                          {rowBookmarkCount > 0 && (
                            <span
                              className={styles.bookmarkCountBadge}
                              title={`${rowBookmarkCount} bookmarked ${rowBookmarkCount === 1 ? "page" : "pages"}`}
                              aria-label={`${rowBookmarkCount} bookmarked ${rowBookmarkCount === 1 ? "page" : "pages"}`}
                            >
                              <Bookmark size={12} fill="currentColor" aria-hidden="true" />
                              <span>{rowBookmarkCount}</span>
                            </span>
                          )}
                        </p>
                      </div>
                      <span className="button-row material-pair-actions">
                        <button
                          type="button"
                          className="button tinted small"
                          aria-label={"Open practice exam: " + exam.title}
                          onClick={(event) =>
                            openCitation(
                              { course, documentId: exam.id, page: 1, label: exam.title },
                              event.currentTarget,
                            )
                          }
                        >
                          Exam
                        </button>
                        <a
                          download className="icon-button material-download-btn"
                          href={sourceLink(course, { documentId: exam.id, page: null, label: exam.title }, true)}
                          title="Download exam"
                          aria-label={"Download practice exam: " + exam.title}
                        >
                          <Download size={16} aria-hidden="true" />
                        </a>
                        {key && (
                          <>
                            <button
                              type="button"
                              className="button secondary small"
                              aria-label={"Open answer key: " + key.title}
                              onClick={(event) =>
                                openCitation(
                                  { course, documentId: key.id, page: 1, label: key.title },
                                  event.currentTarget,
                                )
                              }
                            >
                              Key
                            </button>
                            <a
                              download className="icon-button material-download-btn"
                              href={sourceLink(course, { documentId: key.id, page: null, label: key.title }, true)}
                              title="Download answer key"
                              aria-label={"Download answer key: " + key.title}
                            >
                              <Download size={16} aria-hidden="true" />
                            </a>
                          </>
                        )}
                      </span>
                    </li>
                  );
                  })}
                  {unpaired.map((doc) => {
                    const source = { documentId: doc.id, page: null, label: doc.title };
                    const studyable = !["exam", "exam-key", "assignment-key"].includes(doc.kind);
                    const isDocActive = activeCitation?.course === course && activeCitation?.documentId === doc.id;
                    const docBookmarkCount = bookmarkCounts.get(doc.id) ?? 0;
                    return (
                      <li className={`content-row material-row${isDocActive ? ` ${styles.activeRow}` : ""}`} key={doc.id}>
                        <FileText className="file-icon" size={19} aria-hidden="true" />
                        <div>
                          <strong>{doc.title}</strong>
                          {isDocActive && (
                            <div>
                              <span className={styles.activePill}>
                                {doc.title} · p. {currentPage}
                              </span>
                            </div>
                          )}
                          <p className={styles.docMetaLine}>
                            <span>
                              <span className="document-kind">{kinds[doc.kind] ?? "Course file"}</span> · {doc.pages}{" "}
                              {doc.pages === 1 ? "page" : "pages"}
                            </span>
                            {docBookmarkCount > 0 && (
                              <span
                                className={styles.bookmarkCountBadge}
                                title={`${docBookmarkCount} bookmarked ${docBookmarkCount === 1 ? "page" : "pages"}`}
                                aria-label={`${docBookmarkCount} bookmarked ${docBookmarkCount === 1 ? "page" : "pages"}`}
                              >
                                <Bookmark size={12} fill="currentColor" aria-hidden="true" />
                                <span>{docBookmarkCount}</span>
                              </span>
                            )}
                          </p>
                        </div>
                        <span className={`button-row ${styles.rowActions}`}>
                          <button
                            type="button"
                            className="button secondary small"
                            aria-label={"Open PDF: " + doc.title}
                            onClick={(event) =>
                              openCitation(
                                { course, documentId: doc.id, page: 1, label: doc.title },
                                event.currentTarget,
                              )
                            }
                          >
                            Open
                          </button>
                          {studyable && <StudyMenu course={course} doc={doc} documents={documents} />}
                          <a
                            download className="icon-button material-download-btn"
                            href={sourceLink(course, source, true)}
                            title="Download PDF"
                            aria-label={"Download PDF: " + doc.title}
                          >
                            <Download size={16} aria-hidden="true" />
                          </a>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </details>
            );
          })}
        </div>
      </section>
    </div>
  );
}
