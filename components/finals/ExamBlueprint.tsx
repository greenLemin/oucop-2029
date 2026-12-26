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
    onChange(applyBlueprintPreset(course, settings, name, weak.map(({ id }) => id)));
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
