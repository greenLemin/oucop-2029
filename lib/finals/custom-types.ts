import type { Objective } from "./types";

export type CustomFocus = { kind: "all" } | { kind: "lectures" | "objectives"; ids: string[] };
export type CustomSettings = {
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
export type CustomSummary = {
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
