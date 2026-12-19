import { eligibleCourseTemplates } from "./calculation-templates";

export function calculationObjectives(course: string) {
  return [
    ...new Set(
      eligibleCourseTemplates(course).flatMap(
        ({ objectiveIds }) => objectiveIds,
      ),
    ),
  ];
}
