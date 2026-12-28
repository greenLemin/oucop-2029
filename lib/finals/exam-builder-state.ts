import type { CustomSettings } from "./custom-types";

export type BlueprintSettings = CustomSettings & {
  preset?: string;
  difficulty?: "foundational" | "applied" | "challenging" | "mixed";
  documentIds?: string[];
};

export type NumericDraft = { synced: number; value: string };

export function commitBoundedInteger(
  raw: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return fallback;
  const upper = Math.max(min, max);
  return Math.max(min, Math.min(upper, parsed));
}

export function numericDraftValue(draft: NumericDraft | null, boundedValue: number): string {
  return draft && draft.synced === boundedValue ? draft.value : String(boundedValue);
}

export function commitNumericDraft(
  draft: NumericDraft | null,
  boundedValue: number,
  min: number,
  max: number,
): number | null {
  if (!draft || draft.synced !== boundedValue) return null;
  return commitBoundedInteger(draft.value, min, max, boundedValue);
}

export function previewNumericDraft(
  draft: NumericDraft | null,
  boundedValue: number,
  min: number,
  max: number,
): number {
  const upper = Math.max(min, max);
  const fallback = Math.max(min, Math.min(upper, boundedValue));
  if (!draft || draft.synced !== boundedValue) return fallback;
  return commitBoundedInteger(draft.value, min, max, fallback);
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
  if (name === "quick" || name === "weak" || name === "challenge" || name === "focused" || name === "review") {
    next.total = name === "quick" ? 5 : name === "review" ? 15 : 10;
    next.multipleChoice = next.total;
    next.calculations = 0;
    next.mode = "study";
    next.minutes = undefined;
    next.difficulty = name === "challenge" ? "challenging" : name === "review" ? "foundational" : "mixed";
    next.focus =
      name === "weak" && weakObjectiveIds.length
        ? { kind: "objectives", ids: weakObjectiveIds }
        : settings.focus;
  } else if (name === "calculations") {
    next.mode = "study";
    next.difficulty = "applied";
    next.minutes = undefined;
    next.focus = settings.focus;
    const calculations = Math.max(settings.calculations, Math.min(10, Math.max(5, settings.total)));
    next.calculations = calculations;
    next.multipleChoice = 0;
    next.total = calculations;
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
    next.focus = settings.focus;
    if (course === "pharmaceutical-care-i-health-module") {
      next.calculations = 0;
      next.multipleChoice = next.total;
    }
  }
  return next;
}
