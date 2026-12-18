import { enabledCalculationTemplates } from "./calculation-templates";

export function calculationObjectives(course: string) {
  return [...new Set(enabledCalculationTemplates(course).flatMap(({ objectiveIds }) => objectiveIds))];
}
