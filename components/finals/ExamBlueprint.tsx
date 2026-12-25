"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { applyBlueprintPreset, type BlueprintSettings } from "@/lib/finals/exam-builder-state";
import type { CustomSettings } from "@/lib/finals/custom-types";
import { feedbackModeLabel } from "@/lib/finals/feedback-mode";
import type { DocumentSummary, Objective } from "@/lib/finals/types";
import { useCitationDrawer } from "./citation-drawer-context";
import styles from "./ExamBlueprint.module.css";

type Props = {
  course: string; documents: DocumentSummary[]; coverage: { id: string; answered: number; correct: number }[];
  total: number; calculations: number; objectives: Objective[]; settings: CustomSettings;
  onChange: (settings: CustomSettings) => void;
};

export function estimateBuildTime(total: number): string {
  const count = Math.max(1, Math.round(total || 1));
  if (count <= 5) return "Est. 20–40 sec build";
  if (count <= 15) return "Est. 45–90 sec build";
  if (count <= 30) return "Est. 1–2 min build";
  if (count <= 55) return "Est. 2–3 min build";
  if (count <= 80) return "Est. 3–5 min build";
  return "Est. 5–7 min build";
}

export function ExamBlueprint({ course, documents, coverage, total, calculations, objectives, settings: rawSettings, onChange }: Props) {
  const { openCitation } = useCitationDrawer();
  const settings = rawSettings as BlueprintSettings;
  const [search, setSearch] = useState("");
  const teaching = documents.filter(({ kind, teaching }) => teaching !== false && ["slide", "handout", "supplement", "study-guide", "reference", "calculation-reference", "drugs", "assignment", "case"].includes(kind));
  const filtered = teaching.filter(({ title, group }) => (title + " " + group).toLowerCase().includes(search.toLowerCase()));
  const selected = settings.documentIds ?? [];
  const weak = coverage.filter(({ answered, correct }) => answered > correct).sort((a, b) => a.correct / a.answered - b.correct / b.answered).filter(({ id }) => objectives.some((objective) => objective.id === id)).slice(0, 10);
  const activePreset = settings.preset;
  const safeTotal = Math.max(1, Number.isFinite(total) ? total : 1);
  const safeCalc = Math.max(0, Math.min(safeTotal, Number.isFinite(calculations) ? calculations : 0));

  function preset(name: string) {
    onChange(applyBlueprintPreset(course, settings, name, weak.map(({ id }) => id)));
  }

  return <section className={styles.panel} aria-label="Exam blueprint">
    <div className={styles.presets} role="group" aria-label="Exam presets">
      <strong>Presets</strong>
      {[["quick", "Quick · 5"], ["weak", "Weak areas · 10"], ["simulation", "Exam simulation"], ["challenge", "Challenge · 10"]].map(([id, label]) => {
        if (id === "weak" && !weak.length) return null;
        const pressed = activePreset === id;
        return (
          <button type="button" key={id} aria-pressed={pressed} onClick={() => preset(id)}>
            {pressed && <Check size={14} aria-hidden="true" />}
            <span>{label}</span>
          </button>
        );
      })}
    </div>
    <div className={styles.row}>
      <label className="field">
        Difficulty
        <select value={settings.difficulty ?? "mixed"} onChange={(event) => onChange({ ...settings, preset: "custom", difficulty: event.target.value as NonNullable<BlueprintSettings["difficulty"]> } as BlueprintSettings)}>
          <option value="mixed">Mixed</option>
          <option value="foundational">Foundational</option>
          <option value="applied">Applied</option>
          <option value="challenging">Challenging</option>
        </select>
      </label>
      <span className={styles.summary}>
        {safeCalc > 0
          ? `${safeTotal - safeCalc} multiple choice · ${safeCalc} calculations · `
          : `${safeTotal} multiple choice · `}
        {feedbackModeLabel(settings.mode)}
        {settings.minutes ? ` · ${settings.minutes} min` : ""}
        {` · ${estimateBuildTime(safeTotal)}`}
        {selected.length > 0 && (
          <>
            {` · ${selected.length} ${selected.length === 1 ? "document" : "documents"} filtered `}
            <button
              type="button"
              className="inline-action"
              onClick={() => onChange({ ...settings, documentIds: undefined } as BlueprintSettings)}
            >
              Clear filters
            </button>
          </>
        )}
      </span>
    </div>
    {teaching.length > 0 && <details className="builder-options">
      <summary>Filter by document {selected.length > 0 && `(${selected.length} selected)`}</summary>
      <p>Leave all unchecked to use every teaching document in your focus.</p>
      <input type="search" aria-label="Search teaching materials" placeholder="Search materials" value={search} onChange={(event) => setSearch(event.target.value)} />
      <div className={styles.documents}>
        {filtered.map((document) => <div key={document.id}>
          <label><input type="checkbox" checked={selected.includes(document.id)} onChange={() => {
            const nextDocumentIds = selected.includes(document.id)
              ? selected.filter((id) => id !== document.id)
              : [...selected, document.id];
            onChange({ ...settings, preset: "custom", documentIds: nextDocumentIds.length ? nextDocumentIds : undefined } as BlueprintSettings);
          }} /> <span>{document.title}<small>{document.group}</small></span></label>
          <button
            type="button"
            className={styles.docOpenBtn}
            aria-label={`Open ${document.title}`}
            onClick={(event) =>
              openCitation(
                {
                  course,
                  documentId: document.id,
                  page: null,
                  label: document.title,
                },
                event.currentTarget,
              )
            }
          >
            Open
          </button>
        </div>)}
        {!filtered.length && <p>No matching teaching materials.</p>}
      </div>
    </details>}
  </section>;
}
