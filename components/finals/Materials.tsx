"use client";

import { useEffect, useState } from "react";
import { ChevronDown, Download, ExternalLink, FileText, Search, X, Sparkles } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import type { DocumentSummary, Source } from "@/lib/finals/types";
import { getData, messageFrom } from "./client";
import { SourceLinks, sanitizeDisplaySnippet } from "./Shared";
import { ActionEmptyState, AsyncLoadingState, RecoverableErrorBanner } from "@/components/ui/async-state";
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

const MAX_COMPARE_EXTRA = 5;

function CompareForm({
  course,
  doc,
  options,
}: {
  course: string;
  doc: DocumentSummary;
  options: DocumentSummary[];
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const toggleOption = (id: string) => {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((item) => item !== id);
      if (prev.length >= MAX_COMPARE_EXTRA) return prev;
      return [...prev, id];
    });
  };
  const atLimit = selected.length >= MAX_COMPARE_EXTRA;
  return (
    <form
      action={"/courses/" + encodeURIComponent(course)}
      method="get"
      className={styles.studyForm}
    >
      <input type="hidden" name="view" value="tutor" />
      <input type="hidden" name="document" value={doc.id} />
      <label className={styles.pageField}>
        Specific page
        <input
          type="number"
          min={1}
          max={doc.pages}
          name="page"
          placeholder={"1–" + doc.pages}
        />
      </label>
      {options.length > 0 && (
        <fieldset className={styles.compareFieldset}>
          <legend>
            Compare with{" "}
            <span>
              ({selected.length}/{MAX_COMPARE_EXTRA})
            </span>
          </legend>
          <div className={styles.compareList}>
            {options.map((o) => {
              const checked = selected.includes(o.id);
              return (
                <label
                  key={o.id}
                  className={
                    styles.compareOption +
                    (!checked && atLimit ? " " + styles.compareOptionDisabled : "")
                  }
                >
                  <input
                    type="checkbox"
                    name="document"
                    value={o.id}
                    checked={checked}
                    disabled={!checked && atLimit}
                    onChange={() => toggleOption(o.id)}
                  />
                  <span>{o.title}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
      <button className="button secondary small">Open Tutor</button>
    </form>
  );
}

export function Materials({ course, documents }: { course: string; documents: DocumentSummary[] }) {
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState("all");
  const [searchRetry, setSearchRetry] = useState(0);
  const [search, setSearch] = useState<{ query: string; group: string; retry: number; matches: SearchMatch[]; error?: string }>();
  const normalized = query.trim().toLowerCase();
  const docs = documents.filter(
    (doc) =>
      (groupFilter === "all" || doc.group === groupFilter) &&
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
        .then(({ matches }) => setSearch({ group: groupFilter, query: normalized, retry: searchRetry, matches }))
        .catch((cause) => {
          if (!controller.signal.aborted) setSearch({ group: groupFilter, query: normalized, retry: searchRetry, matches: [], error: messageFrom(cause) });
        });
    }, 230);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [course, normalized, groupFilter, searchRetry]);

  const active = search?.query === normalized && search.group === groupFilter && search.retry === searchRetry && normalized.length >= 2 ? search : undefined;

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

        <label className={"field " + styles.groups}>Material group
          <select value={groupFilter} onChange={event => setGroupFilter(event.target.value)}>
            <option value="all">All materials</option>
            {groups.map(group => <option key={group} value={group}>{group}</option>)}
          </select>
        </label>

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
            <p className="sr-only" role="status">
              {active && !active.error ? active.matches.length + " matching course text excerpts." : ""}
            </p>
            {!active ? (
              <AsyncLoadingState label="Searching course text…" compact lines={2} />
            ) : active.error ? (
              <RecoverableErrorBanner
                message={active.error}
                retryLabel="Retry"
                onRetry={() => setSearchRetry((count) => count + 1)}
              />
            ) : active.matches.length ? (
              <div className="excerpt-cards">
                {active.matches.map((match) => (
                  <article className="excerpt-card" key={match.id}>
                    <SourceLinks course={course} sources={[match.source]} />
                    <p className="excerpt">
                      <HighlightText text={sanitizeDisplaySnippet(match.text)} query={normalized} />
                    </p>
                  </article>
                ))}
              </div>
            ) : docs.length === 0 ? (
              <ActionEmptyState
                title="No matching materials"
                description={
                  groupFilter !== "all"
                    ? "No document titles or lecture passages matched in this material group."
                    : "No document titles or lecture passages matched this search."
                }
                action={
                  groupFilter !== "all"
                    ? {
                        label: "Reset filters",
                        onClick: () => {
                          setQuery("");
                          setGroupFilter("all");
                        },
                        variant: "secondary",
                      }
                    : {
                        label: "Clear search",
                        onClick: () => setQuery(""),
                        variant: "secondary",
                      }
                }
              />
            ) : (
              <p className="muted" style={{ marginTop: ".5rem" }}>
                No matching excerpts in course text.
              </p>
            )}
          </section>
        )}

        {docs.length === 0 && normalized.length < 2 && (
          <ActionEmptyState
            title={documents.length ? "No matching document titles" : "No course materials yet"}
            description={
              documents.length
                ? "Try a lecture topic, or reset your current search and group filter."
                : "Course PDFs and study guides will appear here once added."
            }
            action={
              documents.length
                ? {
                    label: groupFilter !== "all" ? "Reset filters" : "Clear search",
                    onClick: () => {
                      setQuery("");
                      setGroupFilter("all");
                    },
                    variant: "secondary",
                  }
                : undefined
            }
          />
        )}

        <div className="material-groups">
          {shownGroups.map((group) => {
            const pairExams = ["Practice exams", "Earlier practice exams", "Mock exams"].includes(group);
            const items = docs.filter((doc) => doc.group === group);
            if (!items.length) return null;
            const order = [
              "slide",
              "handout",
              "assignment",
              "assignment-key",
              "case",
              "supplement",
              "study-guide",
              "scope-guide",
              "calculation-reference",
              "reference",
              "drugs",
            ];
            const kindRank = (kind: string) => {
              const idx = order.indexOf(kind);
              return idx === -1 ? order.length : idx;
            };
            const sorted = [...items].sort((a, b) =>
              pairExams ? a.id.localeCompare(b.id) : kindRank(a.kind) - kindRank(b.kind) || a.title.localeCompare(b.title),
            );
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
                open={Boolean(normalized) || pairExams || group === groups[0]}
              >
                <summary>
                  <strong>{group}</strong>
                  <span className="meta-pill">
                    {items.length} {items.length === 1 ? "PDF" : "PDFs"}
                  </span>
                  <ChevronDown size={17} className="accordion-chevron" aria-hidden="true" />
                </summary>
                <ul className="content-list">
                  {pairs.map(({ exam, key }) => (
                    <li className="content-row material-row material-pair" key={exam.id}>
                      <FileText className="file-icon" size={19} aria-hidden="true" />
                      <div>
                        <strong>{exam.title}</strong>
                        <p>
                          Practice exam · {exam.pages} pages
                          {key ? ` · Answer key · ${key.pages} pages` : ""}
                        </p>
                      </div>
                      <span className="button-row material-pair-actions">
                        <a
                          className="button primary small"
                          href={sourceLink(course, { documentId: exam.id, page: null, label: exam.title })}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={"Open practice exam: " + exam.title}
                        >
                          Exam
                        </a>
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
                            <a
                              className="button secondary small"
                              href={sourceLink(course, { documentId: key.id, page: null, label: key.title })}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={"Open answer key: " + key.title}
                            >
                              Key
                            </a>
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
                  ))}
                  {unpaired.map((doc) => {
                    const source = { documentId: doc.id, page: null, label: doc.title };
                    const studyable = !["exam", "exam-key", "assignment-key"].includes(doc.kind);
                    const tutorHref = (mode: string) => `/courses/${encodeURIComponent(course)}?view=tutor&document=${encodeURIComponent(doc.id)}&mode=${mode}`;
                    return (
                      <li className="content-row material-row" key={doc.id}>
                        <FileText className="file-icon" size={19} aria-hidden="true" />
                        <div>
                          <strong>{doc.title}</strong>
                          <p>
                            <span className="document-kind">{kinds[doc.kind] ?? "Course file"}</span> · {doc.pages}{" "}
                            {doc.pages === 1 ? "page" : "pages"}
                          </p>
                        </div>
                        <span className={`button-row ${styles.rowActions}`}>
                          <a
                            className="button secondary small"
                            href={sourceLink(course, source)}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={"Open PDF: " + doc.title}
                          >
                            Open
                            <ExternalLink size={13} aria-hidden="true" />
                          </a>
                          {studyable && <details className={styles.studyMenu}>
                            <summary aria-label={`Study ${doc.title}`}><Sparkles size={14} aria-hidden="true" /> Study</summary>
                            <nav aria-label={`Study actions for ${doc.title}`}>
                              <a href={tutorHref("ask")}>Ask</a><a href={tutorHref("guide")}>Study guide</a>
                              <a href={tutorHref("quiz")}>Quiz me</a><a href={tutorHref("cards")}>Flashcards</a>
                              <a href={tutorHref("teach")}>Teach-back</a>
                              <CompareForm
                                course={course}
                                doc={doc}
                                options={documents.filter(
                                  (o) =>
                                    o.id !== doc.id &&
                                    !["exam", "exam-key", "assignment-key"].includes(o.kind),
                                )}
                              />
                            </nav>
                          </details>}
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
