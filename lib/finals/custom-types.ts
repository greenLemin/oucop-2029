import type { Objective } from "./types";

export type CustomFocus = { kind: "all" } | { kind: "lectures" | "objectives"; ids: string[] };
export type CustomSettings = {
  difficulty?: "foundational"|"applied"|"challenging"|"mixed";
  documentIds?: string[];
  preset?: string;
  grounded?: boolean;
  total: number;
  multipleChoice: number;
  calculations: number;
  focus: CustomFocus;
  mode: "exam" | "study";
  minutes?: number;
};
export type CustomStatus = "building" | "paused" | "ready";
export type BuildPause =
  | { kind: "daily-limit" | "provider-throttled"; retryAt: number }
  | { kind: "provider-output" | "provider-access" | "provider-timeout"; retryAt?: number }
  | { kind: "user" | "provider-configuration" | "provider-policy" | "focus-changed" }
  | { kind: "evidence" };
export const providerAttemptLimit = 6;
export type ProviderProgress = {
  kind: "provider-output" | "provider-access" | "provider-timeout";
  stage: string;
  attempts: number;
  limit: number;
  lastKind?: string;
  serviceCode?: string;
};
export type BuildStage = "reading" | "drafting" | "verifying" | "ready";
export type ReadingProgress = {
  sectionsRead: number;
  totalSections: number;
};
export type CustomSummary = {
  stage?: BuildStage;
  readingProgress?: ReadingProgress;
  pendingCount?: number;
  activeLabel?: string;
  id: string;
  title: string;
  settings: CustomSettings;
  status: CustomStatus;
  readyCount: number;
  multipleChoiceReady: number;
  calculationsReady: number;
  issue: string | null;
  pause?: BuildPause;
  providerProgress?: ProviderProgress;
  leaseBusy?: boolean;
  retryAfterMs?: number;
  revision: number;
  updatedAt: number;
  openAttemptId: string | null;
  latestSubmittedAttemptId: string | null;
  hasAttempts: boolean;
};

export function selectedObjectives(objectives: Objective[], focus: CustomFocus): Objective[] {
  switch (focus.kind) {
    case "all": return objectives;
    case "lectures": return objectives.filter(({ topic }) => focus.ids.includes(topic));
    case "objectives": return objectives.filter(({ id }) => focus.ids.includes(id));
  }
}

export function balancedObjectiveTargets(objectives: Objective[], total: number) {
  if (objectives.length === 0) return [];
  const count = Math.max(0, Math.trunc(total));
  const base = Math.floor(count / objectives.length);
  const remainder = count % objectives.length;
  return objectives.map(({ id }, index) => ({ id, target: base + (index < remainder ? 1 : 0) }));
}

export function buildLimits(selection: Objective[], customOnly?: boolean) {
  const multiTopic = customOnly && selection.some(({ topic }) => topic !== selection[0].topic);
  return multiTopic ? { questionLimit: 72, batchSize: 2 } : { questionLimit: 100, batchSize: 2 };
}

export function isProviderRetryPause(pause?: { kind: string }) {
  return pause?.kind === "provider-throttled" || pause?.kind === "provider-output" ||
    pause?.kind === "provider-access" || pause?.kind === "provider-timeout";
}

export function providerRetryDeadline(pause?: { kind: string; retryAt?: number }) {
  return isProviderRetryPause(pause) && Number.isFinite(pause?.retryAt) ? pause?.retryAt : undefined;
}

export function summarizeBuildProgress(
  status: CustomStatus,
  state: {
    pending?: { items: unknown[] };
    reading?: { notes: string[]; totalSections?: number };
    activeTopic?: string;
    activeObjective?: string;
  },
): {
  stage: BuildStage;
  pendingCount: number;
  readingProgress?: ReadingProgress;
  activeLabel?: string;
} {
  const pendingCount = state.pending?.items.length ?? 0;
  const totalSections = state.reading?.totalSections;
  const readingProgress = typeof totalSections === "number" && Number.isInteger(totalSections) && totalSections > 0
    ? { sectionsRead: Math.min(state.reading?.notes.length ?? 0, totalSections), totalSections }
    : undefined;
  const stage: BuildStage = status === "ready"
    ? "ready"
    : pendingCount > 0
      ? "verifying"
      : status === "building" && readingProgress && readingProgress.sectionsRead < readingProgress.totalSections
        ? "reading"
        : "drafting";
  const rawLabel = status === "ready" ? undefined : (state.activeObjective || state.activeTopic)?.trim();
  const activeLabel = rawLabel
    ? (rawLabel.length > 119 ? rawLabel.slice(0, 118).trimEnd() + "…" : rawLabel)
    : undefined;
  return {
    stage,
    pendingCount,
    ...(readingProgress ? { readingProgress } : {}),
    ...(activeLabel ? { activeLabel } : {}),
  };
}
