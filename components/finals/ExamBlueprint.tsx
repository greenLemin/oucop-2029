"use client";

import { Check } from "lucide-react";
import type { CustomSettings } from "@/lib/finals/custom-types";
import type { Objective } from "@/lib/finals/types";
import styles from "./ExamBlueprint.module.css";

export { estimateBuildTime } from "./ExamBuilderControls";

type BlueprintSettings = CustomSettings & { preset?: string; difficulty?: "foundational" | "applied" | "challenging" | "mixed"; documentIds?: string[] };
type Props = {
  course: string;
  coverage: { id: string; answered: number; correct: number }[];
  objectives: Objective[];
  settings: CustomSettings;
  onChange: (settings: CustomSettings) => void;
};

export function ExamBlueprint({ course, coverage, objectives, settings: rawSettings, onChange }: Props) {
  const settings = rawSettings as BlueprintSettings;
  const weak = coverage
    .filter(({ answered, correct }) => answered > correct)
    .sort((a, b) => a.correct / a.answered - b.correct / b.answered)
    .filter(({ id }) => objectives.some((objective) => objective.id === id))
    .slice(0, 10);
  const activePreset = settings.preset;

  function preset(name: string) {
    const next: BlueprintSettings = { ...settings, preset: name };
    if (name === "quick" || name === "weak" || name === "challenge") {
      next.total = name === "quick" ? 5 : 10;
      next.multipleChoice = next.total;
      next.calculations = 0;
      next.mode = "study";
      next.minutes = undefined;
      next.difficulty = name === "challenge" ? "challenging" : "mixed";
      next.focus = name === "weak" && weak.length ? { kind: "objectives", ids: weak.map(({ id }) => id) } : { kind: "all" };
    } else if (name === "simulation") {
      next.mode = "exam";
      next.difficulty = "mixed";
      const formats: Record<string, [number, number, number?]> = {
        "pharmacokinetics": [34, 11, 120], "pharmacy-practice-iii": [50, 7],
        "pharmaceutical-biotechnology": [50, 0], "principles-of-drug-action-ii": [50, 0, 100],
        "pharmaceutical-care-i-health-module": [65, 0], "public-health-policy": [50, 0],
      };
      const format = formats[course];
      if (format) { next.total = format[0]; next.calculations = format[1]; next.multipleChoice = format[0] - format[1]; next.minutes = format[2]; }
      next.focus = { kind: "all" };
      if (course === "pharmaceutical-care-i-health-module") { next.calculations = 0; next.multipleChoice = next.total; }
    }
    onChange(next);
  }

  return (
    <div className={styles.panel}>
      <span className={styles.label}>Presets</span>
      <div className={styles.presets} role="group" aria-label="Exam presets">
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
    </div>
  );
}
