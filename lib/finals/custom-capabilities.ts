import templates from "../../data/calculation-templates.json";
import { buildLimits } from "./custom-types";
import type { DocumentSummary, Objective } from "./types";

export type CalculationTemplateCapability = {
  objectiveIds: string[];
  documentIds: string[];
  variants: number;
};

export type ExamBuildEstimate = {
  steps: number;
  minMinutes: number;
  maxMinutes: number;
  label: string;
};

const TEACHING_DOCUMENT_KINDS = new Set([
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

export function calculationObjectives(course: string) {
  return [...new Set(templates.filter(({ courseId }) => courseId === course).flatMap(({ objectiveIds }) => objectiveIds))];
}

export function calculationCapabilities(course: string): CalculationTemplateCapability[] {
  return templates
    .filter(({ id, courseId }) => courseId === course && id !== "warfarin-weekly-dose-percentage")
    .map(({ objectiveIds, sourceRefs, inputs }) => ({
      objectiveIds: [...objectiveIds],
      documentIds: [...new Set(sourceRefs.map(({ documentId }) => documentId))],
      variants: inputs.reduce(
        (variants, { min, max, step }) => variants * (1 + Math.round((max - min) / step)),
        1,
      ),
    }));
}

export function calculationCapacity(
  capabilities: CalculationTemplateCapability[],
  objectives: Pick<Objective, "id">[],
  documentIds?: string[],
): number {
  const allowed = new Set(objectives.map(({ id }) => id));
  const selectedDocs = documentIds?.length ? new Set(documentIds) : null;
  return capabilities
    .filter(
      (template) =>
        template.objectiveIds.some((id) => allowed.has(id)) &&
        (!selectedDocs || template.documentIds.every((docId) => selectedDocs.has(docId))),
    )
    .reduce((sum, { variants }) => sum + variants, 0);
}

export function estimateExamBuild(
  total: number,
  calculations: number,
  selection: Objective[],
  customOnly?: boolean,
): ExamBuildEstimate {
  const safeTotal = Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0;
  const safeCalculations = Number.isFinite(calculations)
    ? Math.max(0, Math.min(safeTotal, Math.trunc(calculations)))
    : 0;
  const multipleChoice = Math.max(0, safeTotal - safeCalculations);
  const { batchSize } = buildLimits(selection, customOnly);
  const mcSteps = multipleChoice > 0 ? Math.ceil(multipleChoice / batchSize) * 2 : 0;
  const calcSteps = safeCalculations > 0 ? Math.ceil(safeCalculations / 5) : 0;
  const steps = mcSteps + calcSteps;
  if (steps === 0) {
    return { steps: 0, minMinutes: 0, maxMinutes: 0, label: "—" };
  }
  const minSeconds = steps * 5;
  const maxSeconds = steps * 8;
  if (maxSeconds < 60) {
    return { steps, minMinutes: 1, maxMinutes: 1, label: `~${steps} ${steps === 1 ? "step" : "steps"} · < 1 min` };
  }
  const minMinutes = Math.max(1, Math.floor(minSeconds / 60));
  const maxMinutes = Math.max(minMinutes, Math.ceil(maxSeconds / 60));
  const duration = minMinutes === maxMinutes ? `~${minMinutes} min` : `${minMinutes}–${maxMinutes} min`;
  return {
    steps,
    minMinutes,
    maxMinutes,
    label: `~${steps} ${steps === 1 ? "step" : "steps"} · ${duration}`,
  };
}

export function matchesObjectiveSearch(objective: Pick<Objective, "title" | "topic">, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return `${objective.title} ${objective.topic}`.toLowerCase().includes(normalized);
}

export function teachingDocuments(documents: DocumentSummary[]): DocumentSummary[] {
  return documents.filter(({ kind, teaching }) => teaching !== false && TEACHING_DOCUMENT_KINDS.has(kind));
}
