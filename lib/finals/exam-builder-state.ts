import type { CustomSettings } from "./custom-types";

export type BlueprintSettings = CustomSettings & {
  preset?: string;
  difficulty?: "foundational" | "applied" | "challenging" | "mixed";
  documentIds?: string[];
};

export type NumericDraft = { synced: number; value: string };

export type CalculationAvailabilityReason =
  | "available"
  | "custom-only"
  | "loading"
  | "no-selection"
  | "document-filters"
  | "focus-unsupported";

export type CalculationAvailabilityInput = {
  total: number;
  requestedCalculations: number;
  focusCanCalculate: boolean;
  selectionCanCalculate: boolean;
  hasDocumentFilters: boolean;
  hasSelection: boolean;
  capabilitiesLoaded?: boolean;
  customOnly?: boolean;
};

export type CalculationAvailability = {
  canCalculate: boolean;
  showCalculations: boolean;
  requestedCalculations: number;
  calculations: number;
  multipleChoice: number;
  reason: CalculationAvailabilityReason;
  notice: string | null;
};

const DOCUMENT_FILTER_CALCULATION_NOTICE =
  "Selected document filters exclude calculation formulas, so this exam will use multiple-choice questions only. Clear filters or include a calculation source document to restore calculations.";

const FOCUS_UNSUPPORTED_CALCULATION_NOTICE =
  "This focus has no calculation problems yet, so this exam will use multiple-choice questions only. Choose All materials or a calculation topic to include calculations.";

export function resolveCalculationAvailability(
  input: CalculationAvailabilityInput,
): CalculationAvailability {
  const safeTotal = Math.max(1, Math.floor(Number.isFinite(input.total) ? input.total : 1));
  const requestedCalculations = Math.max(
    0,
    Math.min(
      safeTotal,
      Math.floor(Number.isFinite(input.requestedCalculations) ? input.requestedCalculations : 0),
    ),
  );

  let canCalculate = false;
  let reason: CalculationAvailabilityReason = "focus-unsupported";
  let notice: string | null = null;

  if (input.customOnly) {
    reason = "custom-only";
  } else if (input.capabilitiesLoaded === false) {
    reason = "loading";
  } else if (!input.hasSelection) {
    reason = "no-selection";
  } else if (input.selectionCanCalculate) {
    canCalculate = true;
    reason = "available";
  } else if (input.hasDocumentFilters && input.focusCanCalculate) {
    reason = "document-filters";
    notice = DOCUMENT_FILTER_CALCULATION_NOTICE;
  } else {
    reason = "focus-unsupported";
    notice = requestedCalculations > 0 ? FOCUS_UNSUPPORTED_CALCULATION_NOTICE : null;
  }

  const calculations = canCalculate ? requestedCalculations : 0;
  const multipleChoice = Math.max(0, safeTotal - calculations);

  return {
    canCalculate,
    showCalculations: canCalculate,
    requestedCalculations,
    calculations,
    multipleChoice,
    reason,
    notice,
  };
}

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
