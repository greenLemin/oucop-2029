import type { CustomSettings } from "./custom-types";

export type BlueprintSettings = CustomSettings & {
  preset?: string;
  difficulty?: "foundational" | "applied" | "challenging" | "mixed";
  documentIds?: string[];
};

export function parseNumericDraft(
  raw: string,
  min: number,
  max: number,
): { draft: string; value: number | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { draft: "", value: null };
  if (!/^\d+$/.test(trimmed)) return { draft: raw, value: null };
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return { draft: raw, value: null };
  const upper = Math.max(min, max);
  return { draft: raw, value: Math.max(min, Math.min(upper, parsed)) };
}

export function commitNumericDraft(raw: string, min: number, max: number): number {
  const { value } = parseNumericDraft(raw, min, max);
  return value ?? min;
}

const simulationFormats: Record<string, [number, number, number?]> = {
  "pharmacokinetics": [34, 11, 120],
  "pharmacy-practice-iii": [50, 7],
  "pharmaceutical-biotechnology": [50, 0],
  "principles-of-drug-action-ii": [50, 0, 100],
  "pharmaceutical-care-i-health-module": [65, 0],
  "public-health-policy": [50, 0],
};

export function applyBlueprintPreset(
  course: string,
  settings: BlueprintSettings,
  name: string,
  weakObjectiveIds: string[],
): BlueprintSettings {
  const next: BlueprintSettings = { ...settings, preset: name, documentIds: undefined };
  if (name === "quick" || name === "weak" || name === "challenge") {
    next.total = name === "quick" ? 5 : 10;
    next.multipleChoice = next.total;
    next.calculations = 0;
    next.mode = "study";
    next.minutes = undefined;
    next.difficulty = name === "challenge" ? "challenging" : "mixed";
    next.focus =
      name === "weak" && weakObjectiveIds.length
        ? { kind: "objectives", ids: weakObjectiveIds }
        : { kind: "all" };
  } else if (name === "simulation") {
    next.mode = "exam";
    next.difficulty = "mixed";
    const format = simulationFormats[course];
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
  return next;
}
