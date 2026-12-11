"use client";

import { useEffect, useState } from "react";
import { ChevronDown, Download, ExternalLink, FileText, Search, X } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import type { DocumentSummary, Source } from "@/lib/finals/types";
import { getData, messageFrom } from "./client";
import { Empty, Notice, SourceLinks, sanitizeDisplaySnippet } from "./Shared";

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

export function Materials({ course, documents }: { course: string; documents: DocumentSummary[] }) {
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState("all");
  const [search, setSearch] = useState<{ query: string; matches: SearchMatch[]; error?: string }>();
  const normalized = query.trim().toLowerCase();
  const docs = documents.filter(
    (doc) =>
      (groupFilter === "all" || doc.group === groupFilter) &&
      [doc.title, doc.group, kinds[doc.kind]].some((value) => value?.toLowerCase().includes(normalized)),
  );
  const groups = [...new Set(documents.map((doc) => doc.group))].sort(
    (a, b) => Number(b === "Practice exams") - Number(a === "Practice exams"),
  );
  const shownGroups = groupFilter === "all" ? groups : groups.filter((group) => group === groupFilter);

  useEffect(() => {
    if (normalized.length < 2) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      void getData<{ matches: SearchMatch[] }>(course, { view: "materials", q: normalized }, controller.signal)
        .then(({ matches }) => setSearch({ query: normalized, matches }))
        .catch((cause) => {
          if (!controller.signal.aborted) setSearch({ query: normalized, matches: [], error: messageFrom(cause) });
        });
    }, 230);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [course, normalized]);

  const active = search?.query === normalized && normalized.length >= 2 ? search : undefined;

  return (
    <div className="workspace">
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
            placeholder="Search slides, handouts, and lecture text…"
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

        <div className="filter-chips" aria-label="Filter materials by group">
          <button
            type="button"
            className="filter-chip"
            aria-pressed={groupFilter === "all"}
            onClick={() => setGroupFilter("all")}
          >
            All materials
          </button>
          {groups.map((group) => (
            <button
              type="button"
              className="filter-chip"
              key={group}
              aria-pressed={groupFilter === group}
              onClick={() => setGroupFilter(group)}
            >
              {group}
            </button>
          ))}
        </div>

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
              <Notice>Searching course text…</Notice>
            ) : active.error ? (
              <Notice error>{active.error}</Notice>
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
              <Empty title="No matching materials">
                <p>Try another phrase or topic.</p>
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
          </Empty>
        )}

        <div className="material-groups">
          {shownGroups.map((group) => {
            const items = docs.filter((doc) => doc.group === group);
            if (!items.length) return null;
            const sorted = [...items].sort((a, b) => {
              const order = ["slide", "handout", "assignment", "assignment-key", "case", "reference", "drugs"];
              return group === "Practice exams" ? a.id.localeCompare(b.id) : order.indexOf(a.kind) - order.indexOf(b.kind);
            });
            const pairs =
              group === "Practice exams"
                ? sorted
                    .filter((doc) => doc.kind === "exam")
                    .map((exam) => ({
                      exam,
                      key: sorted.find((doc) => doc.kind === "exam-key" && doc.id === exam.id + "-key"),
                    }))
                : [];
            const pairedIds = new Set(pairs.flatMap(({ exam, key }) => [exam.id, ...(key ? [key.id] : [])]));
            const unpaired = group === "Practice exams" ? sorted.filter((doc) => !pairedIds.has(doc.id)) : sorted;

            return (
              <details
                className="material-group"
                key={group}
                open={Boolean(normalized) || group === "Practice exams" || group === groups[0]}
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
                          className="icon-button material-download-btn"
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
                              className="icon-button material-download-btn"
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
                        <span className="button-row">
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
                          <a
                            className="icon-button material-download-btn"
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
