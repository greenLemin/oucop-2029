"use client";

import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { teachingDocuments } from "@/lib/finals/custom-capabilities";
import { buildLimits } from "@/lib/finals/custom-types";
import type { CustomSettings } from "@/lib/finals/custom-types";
import type { DocumentSummary, Objective } from "@/lib/finals/types";
import { sourceLink } from "@/lib/finals/links";
import styles from "./ExamBlueprint.module.css";

type BlueprintSettings = CustomSettings & {
  preset?: string;
  difficulty?: "foundational" | "applied" | "challenging" | "mixed";
  documentIds?: string[];
};

const SIMULATION_FORMATS: Record<string, [number, number, number?]> = {
  "pharmacokinetics": [34, 11, 120],
  "pharmacy-practice-iii": [50, 7],
  "pharmaceutical-biotechnology": [50, 0],
  "principles-of-drug-action-ii": [50, 0, 100],
  "pharmaceutical-care-i-health-module": [65, 0],
  "public-health-policy": [50, 0],
};

type Props = {
  course: string;
  documents: DocumentSummary[];
  coverage: { id: string; answered: number; correct: number }[];
  objectives: Objective[];
  settings: CustomSettings;
  customOnly?: boolean;
  onChange: (settings: CustomSettings) => void;
};

export function ExamBlueprint({
  course,
  documents,
  coverage,
  objectives,
  settings: rawSettings,
  customOnly,
  onChange,
}: Props) {
  const settings = rawSettings as BlueprintSettings;
  const [search, setSearch] = useState("");
  const [docsOpen, setDocsOpen] = useState(false);
  const docsPanelId = useId();
  const weakHintId = useId();

  const teaching = teachingDocuments(documents);
  const query = search.trim().toLowerCase();
  const filtered = teaching.filter(({ title, group }) =>
    !query || `${title} ${group}`.toLowerCase().includes(query),
  );
  const selected = settings.documentIds ?? [];
  const selectedSet = new Set(selected);
  const filteredIds = filtered.map(({ id }) => id);
  const allFilteredSelected = filteredIds.length > 0 && filteredIds.every((id) => selectedSet.has(id));
  const anyFilteredSelected = filteredIds.some((id) => selectedSet.has(id));

  const weak = coverage
    .filter(({ answered, correct }) => answered > correct)
    .sort((a, b) => a.correct / a.answered - b.correct / b.answered)
    .filter(({ id }) => objectives.some((objective) => objective.id === id))
    .slice(0, 10);

  const isUnmappedSimulation = settings.preset === "simulation" && !SIMULATION_FORMATS[course];

  function preset(name: string) {
    if (name === "weak" && !weak.length) return;
    const next: BlueprintSettings = { ...settings, preset: name };
    if (name === "quick" || name === "weak" || name === "challenge") {
      next.total = name === "quick" ? 5 : 10;
      next.multipleChoice = next.total;
      next.calculations = 0;
      next.mode = "study";
      next.minutes = undefined;
      next.difficulty = name === "challenge" ? "challenging" : "mixed";
      next.focus =
        name === "weak" && weak.length
          ? { kind: "objectives", ids: weak.map(({ id }) => id) }
          : { kind: "all" };
    } else if (name === "simulation") {
      next.mode = "exam";
      next.difficulty = "mixed";
      next.focus = { kind: "all" };
      const { questionLimit } = buildLimits(objectives, customOnly);
      const format = SIMULATION_FORMATS[course];
      if (format) {
        const cappedTotal = Math.min(format[0], questionLimit);
        const cappedCalcs =
          customOnly || course === "pharmaceutical-care-i-health-module"
            ? 0
            : Math.min(format[1], cappedTotal);
        next.total = cappedTotal;
        next.calculations = cappedCalcs;
        next.multipleChoice = cappedTotal - cappedCalcs;
        next.minutes = format[2];
      } else {
        const fallbackTotal = Math.min(50, questionLimit);
        next.total = fallbackTotal;
        next.calculations = 0;
        next.multipleChoice = fallbackTotal;
        next.minutes = undefined;
      }
    }
    onChange(next);
  }

  function selectAllFilteredDocuments() {
    if (!filteredIds.length) return;
    const merged = [...new Set([...selected, ...filteredIds])];
    onChange({ ...settings, preset: "custom", documentIds: merged } as BlueprintSettings);
  }

  function clearFilteredDocuments() {
    if (!anyFilteredSelected) return;
    const filteredSet = new Set(filteredIds);
    const remaining = selected.filter((id) => !filteredSet.has(id));
    onChange({
      ...settings,
      preset: "custom",
      documentIds: remaining.length ? remaining : undefined,
    } as BlueprintSettings);
  }

  const presetItems: readonly [string, string][] = [
    ["quick", "Quick · 5"],
    ["weak", "Weak areas · 10"],
    ["simulation", "Exam simulation"],
    ["challenge", "Challenge · 10"],
  ];

  return (
    <section className={styles.panel} aria-label="Exam blueprint">
      <div className={styles.presetBlock}>
        <span className={styles.sectionLabel}>Presets</span>
        <div className={styles.presets} role="group" aria-label="Exam presets">
          {presetItems.map(([id, label]) => {
            const isWeakDisabled = id === "weak" && weak.length === 0;
            const isActive = !isWeakDisabled && settings.preset === id;
            if (isWeakDisabled) {
              return (
                <div className={styles.disabledPresetGroup} key={id}>
                  <button
                    type="button"
                    className={styles.presetButton}
                    aria-pressed="false"
                    aria-describedby={weakHintId}
                    disabled
                  >
                    {label}
                  </button>
                  <span id={weakHintId} className={styles.presetHint}>
                    Complete practice questions to unlock weak areas
                  </span>
                </div>
              );
            }
            return (
              <button
                type="button"
                key={id}
                className={styles.presetButton}
                aria-pressed={isActive}
                onClick={() => preset(id)}
              >
                {label}
              </button>
            );
          })}
        </div>
        {isUnmappedSimulation && (
          <p className={styles.fallbackNote}>
            Using default simulation blueprint ({settings.total} questions, feedback after submission).
          </p>
        )}
      </div>

      <div className={styles.row}>
        <label className="field">
          Difficulty
          <select
            value={settings.difficulty ?? "mixed"}
            onChange={(event) =>
              onChange({
                ...settings,
                preset: "custom",
                difficulty: event.target.value as NonNullable<BlueprintSettings["difficulty"]>,
              } as BlueprintSettings)
            }
          >
            <option value="mixed">Mixed</option>
            <option value="foundational">Foundational</option>
            <option value="applied">Applied</option>
            <option value="challenging">Challenging</option>
          </select>
        </label>

        {teaching.length > 0 && (
          <div className={styles.docControls}>
            <button
              type="button"
              className={styles.docToggle}
              aria-expanded={docsOpen}
              aria-controls={docsPanelId}
              onClick={() => setDocsOpen((open) => !open)}
            >
              <span>
                Filter by document ({selected.length > 0 ? `${selected.length} selected` : `All ${teaching.length}`})
              </span>
              <ChevronDown
                size={14}
                className={docsOpen ? styles.chevronOpen : styles.chevron}
                aria-hidden="true"
              />
            </button>
            <span className={styles.divider} aria-hidden="true">|</span>
            <div className={styles.bulkActions}>
              <button
                type="button"
                className={styles.bulkButton}
                disabled={allFilteredSelected || filteredIds.length === 0}
                onClick={selectAllFilteredDocuments}
              >
                Select all
              </button>
              <button
                type="button"
                className={styles.bulkButtonMuted}
                disabled={!anyFilteredSelected}
                onClick={clearFilteredDocuments}
              >
                Clear
              </button>
            </div>
          </div>
        )}
      </div>

      {teaching.length > 0 && docsOpen && (
        <div id={docsPanelId} className={styles.docDrawer}>
          <p className={styles.docHint}>Leave all unchecked to use every teaching document in your focus.</p>
          <div className={styles.docToolbar}>
            <input
              type="search"
              aria-label="Search teaching materials"
              placeholder="Search materials"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <div className={styles.bulkActions}>
              <button
                type="button"
                className={styles.bulkButton}
                disabled={allFilteredSelected || filteredIds.length === 0}
                onClick={selectAllFilteredDocuments}
              >
                Select all
              </button>
              <button
                type="button"
                className={styles.bulkButtonMuted}
                disabled={!anyFilteredSelected}
                onClick={clearFilteredDocuments}
              >
                Clear
              </button>
            </div>
          </div>
          <div className={styles.documents}>
            {filtered.map((document) => (
              <div key={document.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={selectedSet.has(document.id)}
                    onChange={() => {
                      const nextIds = selectedSet.has(document.id)
                        ? selected.filter((id) => id !== document.id)
                        : [...selected, document.id];
                      onChange({
                        ...settings,
                        preset: "custom",
                        documentIds: nextIds.length ? nextIds : undefined,
                      } as BlueprintSettings);
                    }}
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
            {!filtered.length && <p className={styles.docHint}>No matching teaching materials.</p>}
          </div>
        </div>
      )}
    </section>
  );
}
