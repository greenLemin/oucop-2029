import { z } from "zod";
import { CLIENT_TAB_ID_PATTERN } from "./build-progress";
import { calculationObjectives, calculationTemplates } from "./custom-capabilities";
import type { BuildState } from "./custom-store";
import { providerAttemptLimit } from "./custom-types";
import type { BuildPause, CustomSettings, CustomStatus, ProviderProgress } from "./custom-types";
import { FinalsError } from "./errors";

export const customTitleSchema = z.string().trim().min(1).max(80);
export const customFocusIdsSchema = z.array(z.string().trim().min(1).max(115)).min(1).max(90);
export const customSettingsSchema = z.object({
  difficulty: z.enum(["foundational", "applied", "challenging", "mixed"]).default("mixed"),
  documentIds: z.array(z.string().min(1).max(150)).max(60).optional(),
  preset: z.string().max(50).optional(),
  grounded: z.literal(true).default(true),
  total: z.number().int().min(1).max(100),
  multipleChoice: z.number().int().min(0).max(100),
  calculations: z.number().int().min(0).max(100),
  mode: z.enum(["exam", "study"]),
  minutes: z.number().int().min(1).max(240).optional(),
  focus: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("all") }),
    z.object({ kind: z.literal("lectures"), ids: customFocusIdsSchema }),
    z.object({ kind: z.literal("objectives"), ids: customFocusIdsSchema }),
  ]),
}) satisfies z.ZodType<CustomSettings>;
export const clientTabIdSchema = z.string().trim().regex(CLIENT_TAB_ID_PATTERN).optional();

export type CorpusCapabilityScope = {
  course: string;
  customOnly?: boolean;
  data: { finalScope?: unknown };
};

export async function isCorpusReady(
  scope: CorpusCapabilityScope,
  checkCorpusReady: () => Promise<boolean>,
): Promise<boolean> {
  if (!scope.customOnly && !scope.data.finalScope) return true;
  try {
    return await checkCorpusReady();
  } catch {
    return false;
  }
}

export async function customExamCapabilities(
  scope: CorpusCapabilityScope,
  checkCorpusReady: () => Promise<boolean>,
) {
  const corpusReady = await isCorpusReady(scope, checkCorpusReady);
  return {
    corpusReady,
    generationMode: corpusReady ? ("grounded" as const) : ("hybrid" as const),
    calculationObjectives: calculationObjectives(scope.course),
    calculationTemplates: calculationTemplates(scope.course),
  };
}

export function assertCalculationsSupported(
  customOnly: boolean | undefined,
  settings: CustomSettings,
): void {
  if (customOnly && settings.calculations) {
    throw new FinalsError("This course supports multiple-choice exams.");
  }
}

export function createInitialBuildState(
  settings: CustomSettings,
  issue: string | null,
): BuildState {
  return { settings, questions: [], stalls: 0, issue };
}

export function assertShortenableDraft(state: BuildState, status?: CustomStatus): void {
  if (
    status === "ready" ||
    state.questions.length >= state.settings.total ||
    !state.questions.length
  ) {
    throw new FinalsError(
      "Only an unfinished draft with generated questions can be kept as a partial exam.",
      409,
    );
  }
}

export function derivedExamTitle(title: string, kind: "shorten" | "replace"): string {
  return title.slice(0, 65) + (kind === "replace" ? " · revised" : " · verified partial");
}

export function deriveGuestBuildStatus(state: BuildState): CustomStatus {
  return state.questions.length === state.settings.total
    ? "ready"
    : state.pause || state.issue
      ? "paused"
      : "building";
}

export type BuildSummaryCore = {
  stage: "drafting" | "verifying" | "ready";
  title: string;
  settings: CustomSettings;
  readyCount: number;
  calculationsReady: number;
  multipleChoiceReady: number;
  issue: string | null;
  pause?: BuildPause;
  providerProgress?: ProviderProgress;
};

export function buildSummaryCore(
  title: string,
  state: BuildState,
  ready = state.questions.length === state.settings.total,
): BuildSummaryCore {
  const calculationsReady = state.questions.filter((question) => question.fields?.length).length;
  const failed = state.providerFailure;
  return {
    stage: ready ? "ready" : state.pending ? "verifying" : "drafting",
    title,
    settings: state.settings,
    readyCount: state.questions.length,
    calculationsReady,
    multipleChoiceReady: state.questions.length - calculationsReady,
    issue: state.issue,
    pause: state.pause,
    ...(failed
      ? {
          providerProgress: {
            kind: failed.kind,
            stage: failed.stage ?? "builder",
            attempts: failed.attempts,
            limit: providerAttemptLimit,
            lastKind: failed.lastKind,
            ...(failed.serviceCode === "output_limit" ? { serviceCode: "output_limit" } : {}),
          },
        }
      : {}),
  };
}

export function isRetryBlocked(pause?: BuildPause, now = Date.now()): boolean {
  return Boolean(
    pause &&
      "retryAt" in pause &&
      pause.kind !== "daily-limit" &&
      pause.retryAt &&
      pause.retryAt > now,
  );
}

export function applyUserPause(state: BuildState): BuildState {
  return {
    ...state,
    pause: { kind: "user" },
    issue: null,
  };
}

export function resetPausedBuildState(state: BuildState): BuildState {
  const next: BuildState = { ...state, issue: null };
  if (!state.pause || state.pause.kind === "evidence") next.stalls = 0;
  if (state.pause?.kind === "evidence") {
    delete next.objectiveFailures;
    delete next.objectiveCooldowns;
    delete next.unavailableProposalObjectives;
    delete next.failedProposalObjective;
  }
  if (
    state.pause?.kind === "provider-output" ||
    state.pause?.kind === "provider-access" ||
    state.pause?.kind === "provider-timeout"
  ) {
    if (state.providerFailure) {
      next.providerFailure = { ...state.providerFailure, attempts: 0 };
    }
  }
  delete next.pause;
  return next;
}
