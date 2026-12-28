"use client";

import { Check } from "lucide-react";
import { applyBlueprintPreset, type BlueprintSettings } from "@/lib/finals/exam-builder-state";
import type { CustomSettings } from "@/lib/finals/custom-types";
import type { Objective } from "@/lib/finals/types";
import styles from "./ExamBlueprint.module.css";

export { estimateBuildTime } from "./ExamBuilderControls";

type Props = {
  course: string;
  coverage: { id: string; answered: number; correct: number }[];
  coverageError?: string;
  objectives: Objective[];
  settings: CustomSettings;
  canCalculate?: boolean;
  onChange: (settings: CustomSettings) => void;
};

export function ExamBlueprint({
  course, coverage, coverageError, objectives, settings: rawSettings, canCalculate, onChange,
}: Props) {
  const settings = rawSettings as BlueprintSettings;
  const weak = coverage
    .filter(({ answered, correct }) => answered > correct)
    .sort((a, b) => a.correct / a.answered - b.correct / b.answered)
    .filter(({ id }) => objectives.some((objective) => objective.id === id))
    .slice(0, 10);
  const activePreset = settings.preset;
  const selected = settings.focus.kind === "all"
    ? objectives
    : settings.focus.kind === "lectures"
      ? objectives.filter((objective) => settings.focus.kind === "lectures" && settings.focus.ids.includes(objective.topic))
      : objectives.filter((objective) => settings.focus.kind === "objectives" && settings.focus.ids.includes(objective.id));
  const lectures = new Set(selected.map(({ topic }) => topic));
  const perObjective = selected.length ? settings.multipleChoice / selected.length : 0;

  function preset(name: string) {
    onChange(applyBlueprintPreset(course, settings, name, weak.map(({ id }) => id)));
  }

  const presets = [
    ["quick", "Quick · 5"],
    ["focused", "Focused · 10"],
    ["weak", "Weak areas · 10"],
    ["review", "Last-minute review · 15"],
    ["challenge", "Challenge · 10"],
    ...(canCalculate ? [["calculations", "Calculation practice"]] : []),
    ["simulation", "Exam simulation"],
  ] as const;

  return (
    <div className={styles.panel}>
      <span className={styles.label}>Presets</span>
      <div className={styles.presets} role="group" aria-label="Exam presets">
        {presets.map(([id, label]) => {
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
      {coverageError ? <p className={styles.preview}>{coverageError}</p> : null}
      {selected.length ? (
        <p className={styles.preview}>
          Planned coverage: {lectures.size} lecture{lectures.size === 1 ? "" : "s"} · {selected.length} objective{selected.length === 1 ? "" : "s"}
          {settings.multipleChoice ? ` · about ${perObjective < 1 ? "fewer than 1" : perObjective.toFixed(perObjective >= 10 ? 0 : 1)} multiple-choice question${settings.multipleChoice === 1 ? "" : "s"} per objective` : ""}
          . This is the plan, not a guarantee that every item will verify.
          {settings.multipleChoice > selected.length * 5
            ? " This focus may be too narrow for the requested count; reduce questions or broaden the lectures."
            : ""}
        </p>
      ) : null}
    </div>
  );
}
