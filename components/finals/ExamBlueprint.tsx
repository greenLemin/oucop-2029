"use client";

import { useMemo, useState } from "react";
import { ChevronDown, X } from "lucide-react";
import type { CustomFocus, CustomSettings } from "@/lib/finals/custom-types";
import type { DocumentSummary, Objective } from "@/lib/finals/types";
import { sourceLink } from "@/lib/finals/links";
import styles from "./ExamBlueprint.module.css";

type BlueprintSettings = CustomSettings & {
  preset?: string;
  difficulty?: "foundational" | "applied" | "challenging" | "mixed";
  documentIds?: string[];
};

type Props = {
  course: string;
  documents: DocumentSummary[];
  coverage: { id: string; answered: number; correct: number }[];
  objectives: Objective[];
  settings: CustomSettings;
  onChange: (settings: CustomSettings) => void;
};

type FilterChip = {
  key: string;
  kind: "lecture" | "objective" | "document";
  id: string;
  label: string;
};

const TEACHING_KINDS = new Set([
  "slide",
  "handout",
  "supplement",
  "study-guide",
  "reference",
  "calculation-reference",
  "drugs",
  "assignment",
  "case",
]);

export function ExamBlueprint({
  course,
  documents,
  coverage,
  objectives,
  settings: rawSettings,
  onChange,
}: Props) {
  const settings = rawSettings as BlueprintSettings;
  const [docSearch, setDocSearch] = useState("");
  const [focusSearch, setFocusSearch] = useState("");
  const [announcement, setAnnouncement] = useState("");

  const teaching = useMemo(
    () => documents.filter(({ kind, teaching: isTeaching }) => isTeaching !== false && TEACHING_KINDS.has(kind)),
    [documents],
  );
  const filteredDocs = useMemo(
    () =>
      teaching.filter(({ title, group }) =>
        (title + " " + group).toLowerCase().includes(docSearch.trim().toLowerCase()),
      ),
    [teaching, docSearch],
  );
  const topics = useMemo(() => [...new Set(objectives.map(({ topic }) => topic))], [objectives]);
  const objectiveById = useMemo(
    () => new Map(objectives.map((objective) => [objective.id, objective])),
    [objectives],
  );
  const documentById = useMemo(
    () => new Map(teaching.map((document) => [document.id, document])),
    [teaching],
  );

  const selectedDocs = useMemo(() => settings.documentIds ?? [], [settings.documentIds]);
  const focus = settings.focus;
  const focusIds = focus.kind === "all" ? [] : focus.ids;

  const weak = useMemo(
    () =>
      coverage
        .filter(({ answered, correct }) => answered > correct)
        .sort((a, b) => a.correct / a.answered - b.correct / b.answered)
        .filter(({ id }) => objectiveById.has(id))
        .slice(0, 10),
    [coverage, objectiveById],
  );

  const chips = useMemo<FilterChip[]>(() => {
    const list: FilterChip[] = [];
    if (focus.kind === "lectures") {
      for (const topic of focus.ids) {
        list.push({ key: `lecture:${topic}`, kind: "lecture", id: topic, label: `Lecture: ${topic}` });
      }
    } else if (focus.kind === "objectives") {
      for (const id of focus.ids) {
        const title = objectiveById.get(id)?.title ?? id;
        list.push({ key: `objective:${id}`, kind: "objective", id, label: `Objective: ${title}` });
      }
    }
    for (const id of selectedDocs) {
      const title = documentById.get(id)?.title ?? id;
      list.push({ key: `document:${id}`, kind: "document", id, label: `PDF: ${title}` });
    }
    return list;
  }, [focus, selectedDocs, objectiveById, documentById]);

  function updateCustom(patch: Partial<BlueprintSettings>) {
    setAnnouncement("");
    onChange({ ...settings, ...patch, preset: "custom" });
  }

  function applyPreset(id: string, label: string) {
    const next: BlueprintSettings = { ...settings, preset: id };
    if (id === "quick" || id === "weak" || id === "challenge") {
      next.total = id === "quick" ? 5 : 10;
      next.multipleChoice = next.total;
      next.calculations = 0;
      next.mode = "study";
      next.minutes = undefined;
      next.difficulty = id === "challenge" ? "challenging" : "mixed";
      next.focus =
        id === "weak" && weak.length
          ? { kind: "objectives", ids: weak.map((item) => item.id) }
          : { kind: "all" };
    } else if (id === "simulation") {
      next.mode = "exam";
      next.difficulty = "mixed";
      const formats: Record<string, [number, number, number?]> = {
        "pharmacokinetics": [34, 11, 120],
        "pharmacy-practice-iii": [50, 7],
        "pharmaceutical-biotechnology": [50, 0],
        "principles-of-drug-action-ii": [50, 0, 100],
        "pharmaceutical-care-i-health-module": [65, 0],
        "public-health-policy": [50, 0],
      };
      const format = formats[course];
      if (format) {
        next.total = format[0];
        next.calculations = format[1];
        next.multipleChoice = format[0] - format[1];
        next.minutes = format[2];
      }
      next.focus = { kind: "all" };
      if (course === "pharmaceutical-care-i-health-module") {
        next.calculations = 0;
        next.multipleChoice = next.total;
      }
    }

    const focusDesc =
      next.focus.kind === "objectives"
        ? `${next.focus.ids.length} weak learning ${next.focus.ids.length === 1 ? "objective" : "objectives"}`
        : "all materials";
    const modeDesc = next.mode === "study" ? "feedback after each question" : "feedback after submission";
    const timerDesc = next.minutes ? `${next.minutes} min timer` : "untimed";
    const docDesc =
      selectedDocs.length > 0
        ? `${selectedDocs.length} selected PDF ${selectedDocs.length === 1 ? "filter remains" : "filters remain"} active.`
        : "No PDF filters active.";
    const countDesc =
      next.calculations > 0
        ? `${next.total} questions (${next.multipleChoice} multiple choice, ${next.calculations} calculations)`
        : `${next.total} ${next.total === 1 ? "question" : "questions"}`;

    setAnnouncement(`Applied ${label}: ${countDesc}, ${modeDesc}, ${timerDesc}, ${focusDesc}. ${docDesc}`);
    onChange(next);
  }

  function handleScopeKindChange(kind: CustomFocus["kind"]) {
    updateCustom({ focus: kind === "all" ? { kind: "all" } : { kind, ids: [] } });
  }

  function toggleFocusId(id: string) {
    if (focus.kind === "all") return;
    const nextIds = focus.ids.includes(id)
      ? focus.ids.filter((value) => value !== id)
      : [...focus.ids, id];
    updateCustom({ focus: { kind: focus.kind, ids: nextIds } });
  }

  function toggleDocumentId(id: string) {
    const nextIds = selectedDocs.includes(id)
      ? selectedDocs.filter((value) => value !== id)
      : [...selectedDocs, id];
    updateCustom({ documentIds: nextIds.length ? nextIds : undefined });
  }

  function removeChip(chip: FilterChip) {
    if (chip.kind === "document") {
      const nextDocs = selectedDocs.filter((id) => id !== chip.id);
      updateCustom({ documentIds: nextDocs.length ? nextDocs : undefined });
      return;
    }
    if (focus.kind === "all") return;
    const nextIds = focus.ids.filter((id) => id !== chip.id);
    updateCustom({ focus: nextIds.length ? { kind: focus.kind, ids: nextIds } : { kind: "all" } });
  }

  function clearAllFilters() {
    updateCustom({ focus: { kind: "all" }, documentIds: undefined });
  }

  const normalizedFocusQuery = focusSearch.trim().toLowerCase();
  const matchingTopics = topics.filter((topic) =>
    focus.kind === "lectures"
      ? topic.toLowerCase().includes(normalizedFocusQuery)
      : objectives.some(
          (objective) =>
            objective.topic === topic &&
            (objective.title + " " + topic).toLowerCase().includes(normalizedFocusQuery),
        ),
  );

  const hasFocusAndDocs = focus.kind !== "all" && focusIds.length > 0 && selectedDocs.length > 0;
  const activeAnnouncement = settings.preset && settings.preset !== "custom" ? announcement : "";

  return (
    <section className={styles.panel} aria-label="Exam blueprint and scope">
      <div className={styles.presetBlock}>
        <div className={styles.presets} role="group" aria-label="Exam presets">
          <strong>Presets</strong>
          {(
            [
              ["quick", "Quick · 5"],
              ["weak", "Weak areas · 10"],
              ["simulation", "Exam simulation"],
              ["challenge", "Challenge · 10"],
            ] as const
          ).map(([id, label]) =>
            id === "weak" && !weak.length ? null : (
              <button
                type="button"
                key={id}
                aria-pressed={settings.preset === id}
                onClick={() => applyPreset(id, label)}
              >
                {label}
              </button>
            ),
          )}
        </div>
        <div role="status" aria-live="polite" aria-atomic="true" className={styles.announcement}>
          {activeAnnouncement && <p>{activeAnnouncement}</p>}
        </div>
      </div>

      <div className={styles.scopeSection}>
        <div className={styles.scopeHeader}>
          <h3>Scope &amp; source materials</h3>
          <p className={styles.scopeCopy}>
            Choose a topic or objective focus, then optionally narrow to specific course PDFs. Selected PDFs narrow questions to those documents within your chosen focus.
          </p>
        </div>

        {chips.length > 0 && (
          <div className={styles.activeFilters} aria-label="Active scope filters">
            <div className={styles.chipList}>
              {chips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  className={styles.chip}
                  aria-label={`Remove ${chip.label}`}
                  onClick={() => removeChip(chip)}
                >
                  <span>{chip.label}</span>
                  <X size={14} aria-hidden="true" />
                </button>
              ))}
              <button
                type="button"
                className={styles.clearButton}
                onClick={clearAllFilters}
              >
                Clear filters
              </button>
            </div>
            {hasFocusAndDocs && (
              <p className={styles.intersectionNote}>
                Questions will only draw from the {selectedDocs.length} selected{" "}
                {selectedDocs.length === 1 ? "PDF" : "PDFs"} covering your selected{" "}
                {focus.kind === "lectures" ? "lecture topics" : "learning objectives"}.
              </p>
            )}
          </div>
        )}

        <div className="form-pair">
          <label className="field">
            Focus
            <select
              value={focus.kind}
              onChange={(event) => handleScopeKindChange(event.target.value as CustomFocus["kind"])}
            >
              <option value="all">All materials</option>
              <option value="lectures">Selected lecture topics</option>
              <option value="objectives">Selected learning objectives</option>
            </select>
          </label>
          <label className="field">
            Difficulty
            <select
              value={settings.difficulty ?? "mixed"}
              onChange={(event) =>
                updateCustom({
                  difficulty: event.target.value as NonNullable<BlueprintSettings["difficulty"]>,
                })
              }
            >
              <option value="mixed">Mixed</option>
              <option value="foundational">Foundational</option>
              <option value="applied">Applied</option>
              <option value="challenging">Challenging</option>
            </select>
          </label>
        </div>

        {focus.kind !== "all" && (
          <fieldset className="focus-picker">
            <legend>{focus.kind === "lectures" ? "Lecture topics" : "Learning objectives"}</legend>
            <input
              type="search"
              className={styles.searchInput}
              placeholder="Search lectures or objectives"
              aria-label="Search lectures or objectives"
              value={focusSearch}
              onChange={(event) => setFocusSearch(event.target.value)}
            />
            <div className="custom-options">
              {matchingTopics.map((topic) =>
                focus.kind === "lectures" ? (
                  <label key={topic}>
                    <input
                      type="checkbox"
                      checked={focusIds.includes(topic)}
                      onChange={() => toggleFocusId(topic)}
                    />
                    <span>{topic}</span>
                  </label>
                ) : (
                  <fieldset key={topic}>
                    <legend>{topic}</legend>
                    {objectives
                      .filter(
                        (objective) =>
                          objective.topic === topic &&
                          (objective.title + " " + topic).toLowerCase().includes(normalizedFocusQuery),
                      )
                      .map(({ id, title }) => (
                        <label key={id}>
                          <input
                            type="checkbox"
                            checked={focusIds.includes(id)}
                            onChange={() => toggleFocusId(id)}
                          />
                          <span>{title}</span>
                        </label>
                      ))}
                  </fieldset>
                ),
              )}
              {!matchingTopics.length && <p className="muted">No matching lectures or objectives.</p>}
            </div>
            <p className="muted">
              {focusIds.length
                ? `${focusIds.length} selected`
                : "Select at least one item to generate an exam."}
            </p>
          </fieldset>
        )}

        {teaching.length > 0 && (
          <details className="builder-options">
            <summary>
              <ChevronDown size={15} className="accordion-chevron" aria-hidden="true" />
              Narrow by PDF {selectedDocs.length > 0 ? `(${selectedDocs.length} selected)` : "(optional)"}
            </summary>
            <p className={styles.scopeCopy}>
              Leave all unchecked to include every teaching PDF matching your focus.
            </p>
            <input
              type="search"
              className={styles.searchInput}
              aria-label="Search teaching materials"
              placeholder="Search course PDFs"
              value={docSearch}
              onChange={(event) => setDocSearch(event.target.value)}
            />
            <div className={styles.documents}>
              {filteredDocs.map((document) => (
                <div key={document.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={selectedDocs.includes(document.id)}
                      onChange={() => toggleDocumentId(document.id)}
                    />
                    <span>
                      {document.title}
                      <small>{document.group}</small>
                    </span>
                  </label>
                  <a
                    href={sourceLink(course, { documentId: document.id, page: null, label: document.title })}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Open ${document.title}`}
                  >
                    Open
                  </a>
                </div>
              ))}
              {!filteredDocs.length && <p>No matching teaching materials.</p>}
            </div>
          </details>
        )}
      </div>
    </section>
  );
}
