import { eligibleCourseTemplates } from "./calculation-templates";
import { canCalculateForSelection, type CalculationTemplateCapability } from "./calculation-selection";

export { canCalculateForSelection, type CalculationTemplateCapability };

export function calculationObjectives(course: string) {
  return [...new Set(eligibleCourseTemplates(course).flatMap(({ objectiveIds }) => objectiveIds))];
}

export function calculationTemplates(course: string): CalculationTemplateCapability[] {
  return eligibleCourseTemplates(course).map(({ objectiveIds, sourceRefs }) => ({
    objectiveIds: [...objectiveIds],
    documentIds: [...new Set(sourceRefs.map(({ documentId }) => documentId))],
  }));
}
