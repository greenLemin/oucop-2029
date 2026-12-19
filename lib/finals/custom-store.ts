import { encodeLeaseToken } from "./build-progress";
import { db, FinalsError } from "./db";
import { providerAttemptLimit } from "./custom-types";
import type {
  BuildPause,
  CustomSettings,
  CustomStatus,
  CustomSummary,
} from "./custom-types";
import type { Evidence } from "./evidence";
import type { Question } from "./types";

export type SavedScope = { user: string; course: string };
export type PendingQuestion = Omit<Question, "rationale">;
export type PendingBatch = {
  items: PendingQuestion[];
  evidence: Evidence[];
  batchId?: string;
  provenance?: "course-evidence" | "general-knowledge";
  requestedCount?: number;
  verifiedCount?: number;
};
export type BuilderRecovery = {
  batchId: string;
  stage: "course-proposal" | "course-verification";
  objectiveId: string;
  requestedCount: number;
  verifiedCount: number;
  singleItem: boolean;
  outputLimitCount: number;
  malformedCount: number;
};
export type KnowledgeDemand = {
  objectiveId: string;
  count: number;
  failures: number;
  createdAt: number;
};
export type BuildState = {
  stateVersion?: 2;
  excluded?: Question[];
  replacement?: number;
  settings: CustomSettings;
  questions: Question[];
  pending?: PendingBatch;
  stalls: number;
  failedProposalObjective?: string;
  unavailableProposalObjectives?: string[];
  sectionLimit?: number;
  reading?: { revision: string; notes: string[] };
  retryHint?: Record<string, string>;
  objectiveFailures?: Record<string, number>;
  objectiveCooldowns?: string[];
  objectiveProposalCounts?: Record<string, number>;
  recovery?: BuilderRecovery;
  knowledgeFallback?: KnowledgeDemand;
  providerFailure?: {
    kind: "provider-output" | "provider-access" | "provider-timeout";
    attempts: number;
    lastKind?: string;
    stage?: string;
    serviceCode?: string;
    objectiveId?: string;
    batchId?: string;
  };
  issue: string | null;
  pause?: BuildPause;
};
export type SavedRow = {
  id: string;
  title: string;
  status: CustomStatus;
  revision: number;
  updated_at: number;
  state: string;
  lease: string | null;
  lease_until: number;
  open_attempt_id?: string | null;
  latest_submitted_attempt_id?: string | null;
  has_attempts?: number;
};

const activeAttempt = `(SELECT a.id FROM finals_attempts a
  WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course AND a.submitted_at IS NULL
    AND (a.deadline IS NULL OR a.deadline > ?)
  ORDER BY a.updated_at DESC, a.id DESC LIMIT 1) AS open_attempt_id,
  (SELECT a.id FROM finals_attempts a
    WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course AND a.submitted_at IS NOT NULL
    ORDER BY a.submitted_at DESC, a.id DESC LIMIT 1) AS latest_submitted_attempt_id,
  EXISTS(SELECT 1 FROM finals_attempts a WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course) AS has_attempts`;

export function buildState(row: SavedRow): BuildState {
  const parsed = JSON.parse(row.state) as BuildState;
  if (
    parsed.objectiveFailures &&
    typeof parsed.objectiveFailures === "object" &&
    !Array.isArray(parsed.objectiveFailures)
  ) {
    parsed.objectiveFailures = Object.fromEntries(
      Object.entries(parsed.objectiveFailures)
        .filter(
          ([id, value]) =>
            typeof id === "string" &&
            Number.isInteger(value) &&
            Number(value) >= 0,
        )
        .map(([id, value]) => [id, Math.max(0, Number(value))]),
    );
  } else {
    delete parsed.objectiveFailures;
  }
  if (Array.isArray(parsed.objectiveCooldowns)) {
    parsed.objectiveCooldowns = [
      ...new Set(
        parsed.objectiveCooldowns.filter(
          (id): id is string => typeof id === "string",
        ),
      ),
    ];
  } else {
    delete parsed.objectiveCooldowns;
  }
  if (
    parsed.objectiveProposalCounts &&
    typeof parsed.objectiveProposalCounts === "object" &&
    !Array.isArray(parsed.objectiveProposalCounts)
  ) {
    parsed.objectiveProposalCounts = Object.fromEntries(
      Object.entries(parsed.objectiveProposalCounts)
        .filter(
          ([id, value]) =>
            typeof id === "string" &&
            Number.isInteger(value) &&
            Number(value) >= 0,
        )
        .map(([id, value]) => [id, Math.max(0, Number(value))]),
    );
  } else {
    delete parsed.objectiveProposalCounts;
  }
  const fallback = parsed.knowledgeFallback as
    | (Partial<KnowledgeDemand> & { objectiveId?: unknown; count?: unknown })
    | undefined;
  if (
    fallback &&
    typeof fallback.objectiveId === "string" &&
    Number.isInteger(fallback.count) &&
    Number(fallback.count) > 0
  ) {
    parsed.knowledgeFallback = {
      objectiveId: fallback.objectiveId,
      count: Number(fallback.count),
      failures: Number.isInteger(fallback.failures)
        ? Math.max(0, Number(fallback.failures))
        : 0,
      createdAt: Number.isSafeInteger(fallback.createdAt)
        ? Number(fallback.createdAt)
        : 0,
    };
  } else {
    delete parsed.knowledgeFallback;
  }
  return parsed;
}

export function customSummary(row: SavedRow): CustomSummary {
  const state = buildState(row);
  const calculationsReady = state.questions.filter(
    (item) => item.fields?.length,
  ).length;
  const failed = state.providerFailure;
  return {
    stage:
      row.status === "ready"
        ? "ready"
        : state.pending
          ? "verifying"
          : "drafting",
    id: row.id,
    title: row.title,
    status: row.status,
    updatedAt: row.updated_at,
    settings: state.settings,
    issue: state.issue,
    pause: state.pause,
    revision: row.revision,
    readyCount: state.questions.length,
    calculationsReady,
    multipleChoiceReady: state.questions.length - calculationsReady,
    ...(failed
      ? {
          providerProgress: {
            kind: failed.kind,
            stage: failed.stage ?? "builder",
            attempts: failed.attempts,
            limit: providerAttemptLimit,
            lastKind: failed.lastKind,
            ...(failed.serviceCode === "output_limit"
              ? { serviceCode: "output_limit" }
              : {}),
          },
        }
      : {}),
    openAttemptId: row.open_attempt_id ?? null,
    latestSubmittedAttemptId: row.latest_submitted_attempt_id ?? null,
    hasAttempts: Boolean(row.has_attempts),
  };
}

export async function findSaved(scope: SavedScope, id: string) {
  const row = await db()
    .prepare(
      `SELECT e.*, ${activeAttempt} FROM finals_custom_exams e
    WHERE e.id=? AND e.user_id=? AND e.course=? AND e.status<>'deleted'`,
    )
    .bind(Date.now(), id, scope.user, scope.course)
    .first<SavedRow>();
  if (!row) throw new FinalsError("This saved exam could not be found.", 404);
  return row;
}

// Attempts may still need the original question set for scoring and review.
export async function deleteSaved(
  scope: SavedScope,
  id: string,
  revision: number,
) {
  const where =
    "id=? AND user_id=? AND course=? AND revision=? AND lease_until<=?";
  const args = [id, scope.user, scope.course, revision, Date.now()];
  const [removed, retained] = await db().batch([
    db()
      .prepare(
        `DELETE FROM finals_custom_exams WHERE ${where} AND status<>'deleted'
      AND NOT EXISTS (SELECT 1 FROM finals_attempts a WHERE a.custom_exam_id=finals_custom_exams.id
        AND a.course=finals_custom_exams.course AND a.user_id=finals_custom_exams.user_id)`,
      )
      .bind(...args),
    db()
      .prepare(
        `UPDATE finals_custom_exams SET status='deleted',revision=revision+1 WHERE ${where} AND status='ready'`,
      )
      .bind(...args),
  ]);
  if (!removed.meta.changes && !retained.meta.changes)
    throw new FinalsError(
      "This exam changed or is still building. Refresh and try again.",
      409,
    );
}

export async function listSaved(scope: SavedScope, offset = 0) {
  const result = await db()
    .prepare(
      `SELECT e.*, ${activeAttempt} FROM finals_custom_exams e
    WHERE e.user_id=? AND e.course=? AND e.status<>'deleted' ORDER BY e.updated_at DESC,e.id DESC LIMIT 31 OFFSET ?`,
    )
    .bind(Date.now(), scope.user, scope.course, offset)
    .all<SavedRow>();
  return {
    exams: result.results.slice(0, 30).map(customSummary),
    more: result.results.length > 30,
  };
}

export async function createSaved(
  scope: SavedScope,
  id: string,
  title: string,
  state: BuildState,
) {
  await db()
    .prepare(
      `INSERT INTO finals_custom_exams(id,user_id,course,title,status,updated_at,state)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    )
    .bind(
      id,
      scope.user,
      scope.course,
      title,
      state.questions.length === state.settings.total
        ? "ready"
        : state.issue
          ? "paused"
          : "building",
      Date.now(),
      JSON.stringify(state),
    )
    .run();
  return findSaved(scope, id);
}

export async function setSavedStatus(
  scope: SavedScope,
  id: string,
  status: "paused" | "building",
  automatic = false,
  expectedRevision?: number,
) {
  for (let cycle = 0; cycle < 4; cycle++) {
    const row = await findSaved(scope, id);
    if (
      row.status === "ready" ||
      (row.status === status && status === "building")
    )
      return row;
    if (
      status === "paused" &&
      row.status === "paused" &&
      buildState(row).pause?.kind === "user"
    )
      return row;
    if (
      expectedRevision !== undefined &&
      cycle === 0 &&
      row.revision !== expectedRevision
    ) {
      expectedRevision = row.revision;
      continue;
    }
    const state = buildState(row);
    if (status === "paused") {
      state.pause = { kind: "user" };
      state.issue = null;
    } else {
      if (
        automatic &&
        (!state.pause ||
          ![
            "provider-throttled",
            "provider-output",
            "provider-access",
            "provider-timeout",
          ].includes(state.pause.kind))
      )
        return row;
      if (
        automatic &&
        (state.pause?.kind === "user" || state.pause?.kind === "focus-changed")
      )
        return row;
      const now = Date.now();
      if (
        state.pause &&
        "retryAt" in state.pause &&
        state.pause.kind !== "daily-limit" &&
        state.pause.retryAt &&
        state.pause.retryAt > now
      )
        return row;
      if (!state.pause || state.pause.kind === "evidence") state.stalls = 0;
      if (state.pause?.kind === "evidence") {
        delete state.objectiveFailures;
        delete state.objectiveCooldowns;
        delete state.unavailableProposalObjectives;
        delete state.failedProposalObjective;
      }
      if (
        state.pause?.kind === "provider-output" ||
        state.pause?.kind === "provider-access" ||
        state.pause?.kind === "provider-timeout"
      ) {
        if (state.providerFailure) state.providerFailure.attempts = 0;
      }
      state.issue = null;
      delete state.pause;
    }
    const result =
      status === "paused"
        ? await db()
            .prepare(
              `UPDATE finals_custom_exams SET status='paused',state=?,updated_at=?,revision=revision+1
          WHERE id=? AND user_id=? AND course=? AND status IN ('building','paused') AND revision=?`,
            )
            .bind(
              JSON.stringify(state),
              Date.now(),
              id,
              scope.user,
              scope.course,
              row.revision,
            )
            .run()
        : await db()
            .prepare(
              `UPDATE finals_custom_exams SET status='building',state=?,updated_at=?,revision=revision+1
          WHERE id=? AND user_id=? AND course=? AND status='paused' AND revision=?`,
            )
            .bind(
              JSON.stringify(state),
              Date.now(),
              id,
              scope.user,
              scope.course,
              row.revision,
            )
            .run();
    if (Number(result.meta.changes ?? 0) === 1) return findSaved(scope, id);
    expectedRevision = undefined;
  }
  return findSaved(scope, id);
}

export async function renameSaved(
  scope: SavedScope,
  id: string,
  title: string,
) {
  await findSaved(scope, id);
  await db()
    .prepare(
      "UPDATE finals_custom_exams SET title=?,updated_at=? WHERE id=? AND user_id=? AND course=?",
    )
    .bind(title, Date.now(), id, scope.user, scope.course)
    .run();
  return findSaved(scope, id);
}

export async function claimSaved(
  scope: SavedScope,
  id: string,
  token: string,
  revision?: number,
  clientTabId?: string,
) {
  const now = Date.now();
  const lease = encodeLeaseToken(clientTabId, token);
  return db()
    .prepare(
      `UPDATE finals_custom_exams SET lease=?,lease_until=?
    WHERE id=? AND user_id=? AND course=? AND status='building' AND (lease IS NULL OR lease_until<=?)
      AND (? IS NULL OR revision=?) RETURNING *`,
    )
    .bind(
      lease,
      now + 105_000,
      id,
      scope.user,
      scope.course,
      now,
      revision ?? null,
      revision ?? null,
    )
    .first<SavedRow>();
}

export async function finishSaved(
  scope: SavedScope,
  row: SavedRow,
  token: string,
  state: BuildState,
  status: CustomStatus,
) {
  const json = JSON.stringify(state);
  if (new TextEncoder().encode(json).byteLength > 900_000)
    throw new FinalsError("This build is too large to save.", 422);
  const result = await db()
    .prepare(
      `UPDATE finals_custom_exams SET state=?,status=?,lease=NULL,lease_until=0,updated_at=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND lease=? AND status='building'`,
    )
    .bind(
      json,
      status,
      Date.now(),
      row.id,
      scope.user,
      scope.course,
      row.revision,
      token,
    )
    .run();
  const saved = await findSaved(scope, row.id);
  return { row: saved, committed: Number(result.meta.changes ?? 0) === 1 };
}

export async function releaseSaved(
  scope: SavedScope,
  id: string,
  token: string,
) {
  await db()
    .prepare(
      "UPDATE finals_custom_exams SET lease=NULL,lease_until=0 WHERE id=? AND user_id=? AND course=? AND lease=?",
    )
    .bind(id, scope.user, scope.course, token)
    .run();
}

export async function readySet(scope: SavedScope, id: string) {
  const row = await findSaved(scope, id);
  if (row.status !== "ready")
    throw new FinalsError(
      "Finish building this exam before starting an attempt.",
      409,
    );
  const { questions, settings } = buildState(row);
  return { title: row.title, questions, settings };
}

export async function readySets(scope: SavedScope, ids: string[]) {
  const entries = new Map<string, Question[]>();
  for (let start = 0; start < ids.length; start += 50) {
    const chunk = ids.slice(start, start + 50);
    const rows = await db()
      .prepare(
        `SELECT * FROM finals_custom_exams WHERE user_id=? AND course=? AND status IN ('ready','deleted')
      AND id IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(scope.user, scope.course, ...chunk)
      .all<SavedRow>();
    for (const row of rows.results)
      entries.set(row.id, buildState(row).questions);
  }
  return entries;
}

export async function previousQuestions(scope: SavedScope, except: string) {
  const rows = await db()
    .prepare(
      `SELECT state FROM finals_custom_exams WHERE user_id=? AND course=?
    AND status='ready' AND id<>? ORDER BY updated_at DESC LIMIT 10`,
    )
    .bind(scope.user, scope.course, except)
    .all<{ state: string }>();
  return rows.results.flatMap(
    ({ state }) => (JSON.parse(state) as BuildState).questions,
  );
}
