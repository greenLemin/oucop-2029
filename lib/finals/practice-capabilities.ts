import { calculationDrillCapabilities } from "./calculation-templates";
import {
  filterDrillableObjectives,
  resolveDrillFocus,
  resolveDrillFocusStatus,
  resolvePracticeTool,
  resolveZeroMissedExamCta,
  type CoursePracticeCapabilities,
  type DrillFocusStatus,
  type PracticeTool,
} from "./practice-tool";
import type { Objective, Question } from "./types";

export {
  filterDrillableObjectives,
  resolveDrillFocus,
  resolveDrillFocusStatus,
  resolvePracticeTool,
  resolveZeroMissedExamCta,
  type CoursePracticeCapabilities,
  type DrillFocusStatus,
  type PracticeTool,
};

export function resolvePracticeCapabilities({
  course,
  objectives,
  hasPremade,
  hasDrills,
  drills,
  drillableObjectiveIds,
  requestedTool,
}: {
  course: string;
  objectives: Objective[];
  hasPremade: boolean;
  /** Whether the course has any active drill-bank questions, computed from its drill pool. */
  hasDrills?: boolean;
  /** Optional raw drill bank used to derive whether active drill questions exist. */
  drills?: readonly Pick<Question, "archived" | "objectiveIds">[];
  /** Optional objective IDs with at least one active in-scope catalog drill question. */
  drillableObjectiveIds?: readonly string[];
  requestedTool?: string | null;
}): CoursePracticeCapabilities {
  const { topics: calculationTopics } = calculationDrillCapabilities(course, objectives);
  const activeObjectives = new Set(objectives.map(({ id }) => id));
  const activeDrills = drills?.filter(
    (question) =>
      !question.archived &&
      question.objectiveIds.every((id) => activeObjectives.has(id)),
  );
  const resolvedDrillableObjectiveIds =
    drillableObjectiveIds !== undefined
      ? [...new Set(drillableObjectiveIds.filter((id) => activeObjectives.has(id)))]
      : activeDrills
        ? [...new Set(activeDrills.flatMap((question) => question.objectiveIds))]
        : [];
  const hasDrillBank =
    hasDrills ??
    (drillableObjectiveIds !== undefined
      ? resolvedDrillableObjectiveIds.length > 0
      : Boolean(activeDrills?.length));
  const hasCatalogDrills = hasPremade || hasDrillBank;
  const drillsAvailable = hasCatalogDrills || calculationTopics.length > 0;
  const initialTool = resolvePracticeTool(requestedTool, {
    hasPremade,
    hasDrills: drillsAvailable,
  });
  return {
    hasPremade,
    hasCatalogDrills,
    drillableObjectiveIds: resolvedDrillableObjectiveIds,
    calculationTopics,
    hasDrills: drillsAvailable,
    initialTool,
  };
}
