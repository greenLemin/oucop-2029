import { eligibleCourseTemplates } from "./calculation-templates";

export type CalculationTemplateCapability = {
  objectiveIds: string[];
  documentIds: string[];
};

export function calculationObjectives(course: string) {
  return [...new Set(eligibleCourseTemplates(course).flatMap(({ objectiveIds }) => objectiveIds))];
}

export function calculationTemplates(course: string): CalculationTemplateCapability[] {
  return eligibleCourseTemplates(course).map(({ objectiveIds, sourceRefs }) => ({
    objectiveIds: [...objectiveIds],
    documentIds: [...new Set(sourceRefs.map(({ documentId }) => documentId))],
  }));
}

export function canCalculateForSelection(
  selectedObjectiveIds: Iterable<string>,
  capabilities?: {
    calculationObjectives?: string[];
    calculationTemplates?: CalculationTemplateCapability[];
  },
  documentIds?: string[],
): boolean {
  const allowedObjectives = new Set(selectedObjectiveIds);
  if (!allowedObjectives.size || !capabilities) return false;
  if (capabilities.calculationTemplates) {
    const allowedDocuments = documentIds?.length ? new Set(documentIds) : null;
    return capabilities.calculationTemplates.some(
      (template) =>
        template.objectiveIds.some((id) => allowedObjectives.has(id)) &&
        (!allowedDocuments || template.documentIds.every((id) => allowedDocuments.has(id))),
    );
  }
  const objectives = capabilities.calculationObjectives ?? [];
  return objectives.some((id) => allowedObjectives.has(id));
}
