export type DrillPool = "all" | "unused" | "incorrect" | "flagged";

export type DrillQuestionProgress = {
  answered: boolean;
  missed: boolean;
  flagged: boolean;
};

export type DrillPoolItem = {
  objectiveIds: string[];
  answered: boolean;
  missed: boolean;
  flagged: boolean;
};

export type DrillSelectionOptions = {
  pool?: DrillPool;
  topics?: string[];
};

export function normalizeDrillProgressEntry(
  value: boolean | DrillQuestionProgress | undefined,
): DrillQuestionProgress | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") {
    return { answered: true, missed: value, flagged: false };
  }
  return value;
}

export function drillProgressRank(state: DrillQuestionProgress | undefined): number {
  if (!state || !state.answered) return 0;
  return state.missed ? 1 : 2;
}

export function matchesDrillPool(
  pool: DrillPool,
  state: DrillQuestionProgress | undefined,
): boolean {
  if (pool === "all") return true;
  if (pool === "unused") return !state?.answered;
  if (pool === "incorrect") return state?.missed === true;
  return state?.flagged === true;
}
