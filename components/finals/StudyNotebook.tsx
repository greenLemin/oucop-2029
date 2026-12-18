"use client";

import { useMemo, useState } from "react";
import {
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  Download,
  Eye,
  EyeOff,
  FileText,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  GENERAL_STUDY_COURSE,
  isNotebookItem,
  safeStudyLink,
  studyCourseTitle,
  type StudyItem,
} from "@/lib/finals/study-items";
import {
  downloadTextFile,
  exportAnkiCsv,
  exportStudyMarkdown,
} from "@/lib/finals/study-export";
import { CourseGlyph } from "./Shell";
import { useAllStudy, type CourseStudyItem } from "./useStudy";
import styles from "./StudyNotebook.module.css";

export type NotebookCourseOption = {
  id: string;
  title: string;
  code?: string;
  externalNotebookUrl?: string;
};

type FilterTab = "all" | "notes" | "cards" | "guides";

const now = () => Date.now();

const CATEGORIES = [
  "Knowledge gap",
  "Misread question",
  "Calculation",
  "Confused concepts",
  "Other",
];

const KIND_LABELS: Record<StudyItem["kind"], string> = {
  note: "Note",
  card: "Flashcard",
  guide: "Study guide",
  quiz: "Quiz",
  plan: "Plan",
};

function matchesTab(item: StudyItem, tab: FilterTab): boolean {
  if (tab === "all") return true;
  if (tab === "notes") return item.kind === "note";
  if (tab === "cards") return item.kind === "card";
  return item.kind === "guide" || item.kind === "quiz";
}

function formatDate(timestamp: number): string {
  if (!timestamp) return "";
  try {
    return new Date(timestamp).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

export function StudyNotebook({
  courses,
}: {
  courses: NotebookCourseOption[];
}) {
  const allCourseIds = useMemo(
    () => [GENERAL_STUDY_COURSE, ...courses.map((c) => c.id)],
    [courses],
  );
  const courseTitleMap = useMemo(() => {
    const map: Record<string, string> = { [GENERAL_STUDY_COURSE]: "General" };
    for (const c of courses) map[c.id] = c.title;
    return map;
  }, [courses]);

  const { items: rawItems, save, remove, status } = useAllStudy(allCourseIds);
  const items = useMemo(() => rawItems.filter(isNotebookItem), [rawItems]);

  const [tab, setTab] = useState<FilterTab>("all");
  const [courseFilter, setCourseFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  // Create form state
  const [newKind, setNewKind] = useState<"note" | "card">("note");
  const [newCourse, setNewCourse] = useState<string>(GENERAL_STUDY_COURSE);
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newCategory, setNewCategory] = useState("");
  const [formError, setFormError] = useState("");

  // Inline edit state
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editCategory, setEditCategory] = useState("");
  const [editError, setEditError] = useState("");

  // Flashcard answer visibility (default revealed in notebook; users can hide for recall)
  const [hiddenCards, setHiddenCards] = useState<Record<string, boolean>>({});

  const courseFiltered = useMemo(
    () =>
      courseFilter === "all"
        ? items
        : items.filter((item) => item.course === courseFilter),
    [items, courseFilter],
  );

  const counts = useMemo(() => {
    let notes = 0;
    let cards = 0;
    let guides = 0;
    for (const item of courseFiltered) {
      if (item.kind === "note") notes++;
      else if (item.kind === "card") cards++;
      else if (item.kind === "guide" || item.kind === "quiz") guides++;
    }
    return { all: courseFiltered.length, notes, cards, guides };
  }, [courseFiltered]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return courseFiltered.filter((item) => {
      if (!matchesTab(item, tab)) return false;
      if (!needle) return true;
      return (
        item.title.toLowerCase().includes(needle) ||
        item.body.toLowerCase().includes(needle) ||
        (item.category?.toLowerCase().includes(needle) ?? false) ||
        (item.sources?.some((s) => s.label.toLowerCase().includes(needle)) ?? false)
      );
    });
  }, [courseFiltered, tab, query]);

  function openCreateForm(kind: "note" | "card" = "note") {
    setNewKind(kind);
    setNewCourse(courseFilter !== "all" ? courseFilter : GENERAL_STUDY_COURSE);
    setNewTitle("");
    setNewBody("");
    setNewCategory("");
    setFormError("");
    setCreating(true);
  }

  function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    const title = newTitle.trim();
    const body = newBody.trim();
    if (!title) {
      setFormError(newKind === "card" ? "Enter a front prompt for this flashcard." : "Enter a title for this note.");
      return;
    }
    if (body.length > 65000) {
      setFormError("Body must be 65,000 characters or fewer.");
      return;
    }
    const id = `manual:${newKind}:${crypto.randomUUID()}`;
    save(newCourse, {
      id,
      kind: newKind,
      title: title.slice(0, 4000),
      body,
      ...(newKind === "note" && newCategory ? { category: newCategory } : {}),
      ...(newKind === "card" ? { dueAt: now() } : {}),
      updatedAt: now(),
    });
    setCreating(false);
    setNewTitle("");
    setNewBody("");
    setNewCategory("");
    setFormError("");
  }

  function startEdit(item: CourseStudyItem) {
    setEditingKey(`${item.course}:${item.id}`);
    setEditTitle(item.title);
    setEditBody(item.body);
    setEditCategory(item.category ?? "");
    setEditError("");
  }

  function handleSaveEdit(item: CourseStudyItem) {
    const title = editTitle.trim();
    const body = editBody.trim();
    if (!title) {
      setEditError("Title cannot be empty.");
      return;
    }
    if (body.length > 65000) {
      setEditError("Body must be 65,000 characters or fewer.");
      return;
    }
    save(item.course, {
      ...item,
      title: title.slice(0, 4000),
      body,
      category: item.kind === "note" ? editCategory || undefined : item.category,
      updatedAt: now(),
    });
    setEditingKey(null);
    setEditError("");
  }

  function handleExportMarkdown() {
    if (!filtered.length) return;
    const exportItems = filtered.map((item) => ({
      ...item,
      courseTitle: courseTitleMap[item.course] ?? studyCourseTitle(item.course),
    }));
    const heading =
      courseFilter === "all"
        ? "Study Notebook"
        : `${courseTitleMap[courseFilter] ?? studyCourseTitle(courseFilter)} — Study Notebook`;
    const md = exportStudyMarkdown(exportItems, {
      heading,
      origin: window.location.origin,
    });
    const slug = courseFilter === "all" ? "all-courses" : courseFilter;
    downloadTextFile(`study-notebook-${slug}.md`, md, "text/markdown;charset=utf-8");
  }

  function handleExportAnkiCsv() {
    if (!filtered.length) return;
    const exportItems = filtered.map((item) => ({
      ...item,
      courseTitle: courseTitleMap[item.course] ?? studyCourseTitle(item.course),
    }));
    const csv = exportAnkiCsv(exportItems);
    const slug = courseFilter === "all" ? "all-courses" : courseFilter;
    downloadTextFile(`study-notebook-${slug}-anki.csv`, csv, "text/csv;charset=utf-8");
  }

  const externalCourses = courses.filter((c) => Boolean(c.externalNotebookUrl));

  return (
    <main id="main-content" className={`frame ${styles.page}`}>
      {/* Vinext uses normal anchors for navigation. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a className={`text-link ${styles.backLink}`} href="/">
        <ChevronLeft size={16} aria-hidden="true" /> Courses
      </a>

      <header className={styles.header}>
        <div className={styles.headerCopy}>
          <h1>Study Notebook</h1>
          <p className={styles.subtitle}>
            Notes, clipped exam rationales, flashcards, and saved chat guides across all courses.
          </p>
        </div>
        <div className={styles.headerActions}>
          <span className={styles.syncBadge} role="status">
            {status}
          </span>
          <button
            type="button"
            className="button secondary small"
            disabled={!filtered.length}
            onClick={handleExportMarkdown}
          >
            <Download size={15} aria-hidden="true" />
            Export Markdown
          </button>
          <button
            type="button"
            className="button secondary small"
            disabled={!filtered.length}
            onClick={handleExportAnkiCsv}
          >
            <Download size={15} aria-hidden="true" />
            Export Anki CSV
          </button>
          <button
            type="button"
            className="button primary small"
            onClick={() => openCreateForm("note")}
          >
            <Plus size={15} aria-hidden="true" />
            New note
          </button>
        </div>
      </header>

      <div className={styles.controls}>
        <div className={styles.tabs} role="group" aria-label="Filter by item type">
          {(
            [
              ["all", "All", counts.all],
              ["notes", "Mistakes and Notes", counts.notes],
              ["cards", "Flashcards", counts.cards],
              ["guides", "Guides and Quizzes", counts.guides],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              className={styles.tab}
              aria-pressed={tab === key}
              onClick={() => setTab(key)}
            >
              <span>{label}</span>
              <span className={styles.tabCount}>{count}</span>
            </button>
          ))}
        </div>

        <div className={styles.filtersRight}>
          <select
            aria-label="Filter by course"
            className={styles.select}
            value={courseFilter}
            onChange={(e) => setCourseFilter(e.target.value)}
          >
            <option value="all">All courses</option>
            <option value={GENERAL_STUDY_COURSE}>General</option>
            {courses.map((course) => (
              <option key={course.id} value={course.id}>
                {course.title}
              </option>
            ))}
          </select>

          <div className={styles.searchWrap}>
            <Search size={16} className={styles.searchIcon} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search notebook"
              className={styles.searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search titles and notes…"
            />
          </div>
        </div>
      </div>

      {creating && (
        <form className={styles.composer} onSubmit={handleCreate}>
          <div className={styles.composerHead}>
            <h2>{newKind === "card" ? "New flashcard" : "New note"}</h2>
            <button
              type="button"
              className="icon-button ghost"
              aria-label="Close new item form"
              onClick={() => setCreating(false)}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>

          <div className={styles.formRow}>
            <label className={styles.field}>
              Type
              <select
                value={newKind}
                onChange={(e) => setNewKind(e.target.value as "note" | "card")}
              >
                <option value="note">Note</option>
                <option value="card">Flashcard</option>
              </select>
            </label>

            <label className={styles.field}>
              Course
              <select
                value={newCourse}
                onChange={(e) => setNewCourse(e.target.value)}
              >
                <option value={GENERAL_STUDY_COURSE}>General</option>
                {courses.map((course) => (
                  <option key={course.id} value={course.id}>
                    {course.title}
                  </option>
                ))}
              </select>
            </label>

            {newKind === "note" && (
              <label className={styles.field}>
                Category (optional)
                <select
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value)}
                >
                  <option value="">None</option>
                  {CATEGORIES.map((category) => (
                    <option key={category} value={category}>
                      {category}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <label className={styles.field}>
            {newKind === "card" ? "Front (question or prompt)" : "Title"}
            <input
              type="text"
              maxLength={4000}
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder={
                newKind === "card"
                  ? "e.g. Half-life equation for first-order elimination"
                  : "e.g. Vancomycin AUC/MIC dosing pearl"
              }
              required
            />
          </label>

          <label className={styles.field}>
            {newKind === "card" ? "Back (answer or rationale)" : "Notes"}
            <textarea
              maxLength={65000}
              value={newBody}
              onChange={(e) => setNewBody(e.target.value)}
              placeholder={
                newKind === "card"
                  ? "Write the answer or explanation to review…"
                  : "Write key takeaways, mechanisms, or exam pearls…"
              }
            />
          </label>

          {formError && (
            <p className={styles.errorText} role="alert">
              {formError}
            </p>
          )}

          <div className={styles.formActions}>
            <button
              type="button"
              className="button secondary small"
              onClick={() => setCreating(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="button primary small"
              disabled={status === "Loading…"}
            >
              {newKind === "card" ? "Save flashcard" : "Save note"}
            </button>
          </div>
        </form>
      )}

      {filtered.length === 0 ? (
        <section className={styles.emptyState} aria-label="Empty notebook state">
          <h2>
            {items.length === 0
              ? "Your Study Notebook is empty"
              : "No matching study items"}
          </h2>
          <p>
            {items.length === 0
              ? "Clip exam rationales during review, save answers from Study Chat, or create a note or flashcard here."
              : "Adjust your course filter, item tab, or search term to see more items."}
          </p>
          <div className="button-row">
            {items.length > 0 ? (
              <button
                type="button"
                className="button secondary small"
                onClick={() => {
                  setTab("all");
                  setCourseFilter("all");
                  setQuery("");
                }}
              >
                Clear filters
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="button primary small"
                  onClick={() => openCreateForm("note")}
                >
                  <Plus size={15} aria-hidden="true" />
                  Create first note
                </button>
                <button
                  type="button"
                  className="button secondary small"
                  onClick={() => openCreateForm("card")}
                >
                  Create flashcard
                </button>
              </>
            )}
          </div>
        </section>
      ) : (
        <ul className={styles.ledger} aria-label="Study notebook items">
          {filtered.map((item) => {
            const itemKey = `${item.course}:${item.id}`;
            const isEditing = editingKey === itemKey;
            const courseLabel =
              courseTitleMap[item.course] ?? studyCourseTitle(item.course);
            const isCardHidden = Boolean(hiddenCards[itemKey]);
            const validHref = item.href && safeStudyLink(item.href) ? item.href : undefined;
            const validSources = (item.sources ?? []).filter((s) => safeStudyLink(s.href));

            return (
              <li key={itemKey} className={styles.entry}>
                <div className={styles.entryMeta}>
                  <span className={styles.courseTag}>{courseLabel}</span>
                  <span className={styles.kindTag}>{KIND_LABELS[item.kind]}</span>
                  {item.category && (
                    <span className={styles.categoryTag}>{item.category}</span>
                  )}
                  <span className={styles.date}>{formatDate(item.updatedAt)}</span>
                </div>

                {isEditing ? (
                  <div className={styles.composer}>
                    <label className={styles.field}>
                      {item.kind === "card" ? "Front" : "Title"}
                      <input
                        type="text"
                        maxLength={4000}
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                      />
                    </label>
                    {item.kind === "note" && (
                      <label className={styles.field}>
                        Category
                        <select
                          value={editCategory}
                          onChange={(e) => setEditCategory(e.target.value)}
                        >
                          <option value="">None</option>
                          {CATEGORIES.map((category) => (
                            <option key={category} value={category}>
                              {category}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className={styles.field}>
                      {item.kind === "card" ? "Back" : "Body"}
                      <textarea
                        maxLength={65000}
                        value={editBody}
                        onChange={(e) => setEditBody(e.target.value)}
                      />
                    </label>
                    {editError && (
                      <p className={styles.errorText} role="alert">
                        {editError}
                      </p>
                    )}
                    <div className={styles.formActions}>
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => setEditingKey(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="button primary small"
                        onClick={() => handleSaveEdit(item)}
                      >
                        Save changes
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <h3 className={styles.entryTitle}>
                      {item.title || `Untitled ${KIND_LABELS[item.kind]}`}
                    </h3>

                    {item.body && (
                      item.kind === "card" ? (
                        !isCardHidden ? (
                          <div className={styles.cardAnswerBox}>
                            <p className={styles.entryBody}>{item.body}</p>
                          </div>
                        ) : null
                      ) : (
                        <p className={styles.entryBody}>{item.body}</p>
                      )
                    )}

                    {(validSources.length > 0 || validHref) && (
                      <div className={styles.sourcesRow}>
                        {validSources.map((source, index) => (
                          <a
                            key={`${source.href}-${index}`}
                            className="citation-pill"
                            href={source.href}
                            target="_blank"
                            rel="noreferrer"
                          >
                            <FileText size={13} aria-hidden="true" />
                            <span>{source.label || "Source"}</span>
                          </a>
                        ))}
                        {validHref && (
                          <a className="text-link" href={validHref}>
                            <BookOpen size={14} aria-hidden="true" />
                            {validHref.startsWith("/chat") ? "Open chat thread" : "Review question"}
                          </a>
                        )}
                      </div>
                    )}

                    <div className={styles.entryActions}>
                      {item.kind === "card" && item.body && (
                        <button
                          type="button"
                          className="button secondary small"
                          onClick={() =>
                            setHiddenCards((prev) => ({
                              ...prev,
                              [itemKey]: !prev[itemKey],
                            }))
                          }
                        >
                          {isCardHidden ? (
                            <>
                              <Eye size={14} aria-hidden="true" /> Reveal answer
                            </>
                          ) : (
                            <>
                              <EyeOff size={14} aria-hidden="true" /> Hide answer
                            </>
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => startEdit(item)}
                      >
                        <Pencil size={14} aria-hidden="true" />
                        Edit
                      </button>
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => remove(item.course, item.id)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        Delete
                      </button>
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {externalCourses.length > 0 && (
        <section
          className={styles.externalSection}
          aria-labelledby="external-notebooks-title"
        >
          <details open>
            <summary className={styles.externalSummary}>
              <div>
                <h2 id="external-notebooks-title" className={styles.externalTitle}>
                  External Gemini Notebooks
                </h2>
                <span className={styles.externalHint}>
                  Open a course NotebookLM workspace in a new tab.
                </span>
              </div>
              <ChevronDown size={18} aria-hidden="true" />
            </summary>
            <nav
              aria-label="External Gemini Notebooks"
              className={`book-list ${styles.externalList}`}
            >
              {externalCourses.map(({ id, title, externalNotebookUrl }) => (
                <a
                  key={id}
                  className="book-link"
                  href={externalNotebookUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <CourseGlyph course={id} />
                  <strong>{title}</strong>
                  <ArrowUpRight
                    size={18}
                    style={{ marginLeft: "auto", flexShrink: 0 }}
                    aria-hidden="true"
                  />
                </a>
              ))}
            </nav>
          </details>
        </section>
      )}
    </main>
  );
}
