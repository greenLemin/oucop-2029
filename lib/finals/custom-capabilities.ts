import templates from "../../data/calculation-templates.json";

export function calculationObjectives(course: string) {
  return [...new Set(templates.filter(({ courseId }) => courseId === course).flatMap(({ objectiveIds }) => objectiveIds))];
}
