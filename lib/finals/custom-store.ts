import { encodeLeaseToken } from "./build-progress";
import {
  applyUserPause,
  assertShortenableDraft,
  buildSummaryCoreFromStored,
  isRetryBlocked,
  resetPausedBuildState,
} from "./custom-exam-shared";
import { db, FinalsError } from "./db";
import type { BuildPause, CustomSettings, CustomStatus, CustomSummary } from "./custom-types";
import type { Evidence } from "./evidence";
import { copyExam } from "./exam-copy";
import type { Question } from "./types";

export type SavedScope = { user: string; course: string };
export type PendingQuestion = Omit<Question, "rationale"> & { rationale?: string };
export type PendingBatch = {
  items: PendingQuestion[];
  evidence: Evidence[];
  batchId?: string;
  provenance?: "course-evidence" | "general-knowledge" | "calculation";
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
  excluded?:Question[];
  replacement?:number;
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
export type StoredSummary = {
  hasPending: boolean;
  settings: CustomSettings;
  issue: string | null;
  pause?: BuildPause;
  readyCount: number;
  calculationsReady: number;
  providerFailure?: BuildState["providerFailure"];
};
export type DedupEntry = {
  stem: string;
  calcLabel?: string;
};
export type SavedRow = {
  id: string;
  title: string;
  status: CustomStatus;
  revision: number;
  updated_at: number;
  state: string;
  summary_json?: string | null;
  dedup_json?: string | null;
  lease: string | null;
  lease_until: number;
  open_attempt_id?: string | null;
  latest_submitted_attempt_id?: string | null;
  has_attempts?: number;
};
type SavedSummaryRow = {
  id: string;
  title: string;
  status: CustomStatus;
  revision: number;
  updated_at: number;
  open_attempt_id?: string | null;
  latest_submitted_attempt_id?: string | null;
  has_attempts?: number;
};
type SavedListRow = SavedSummaryRow & {
  summary_json: string | null;
};
export type SavedCompactRow = SavedSummaryRow & {
  summary_json?: string | null;
  lease: string | null;
  lease_until: number;
  state?: string;
};

const activeAttempt = `(SELECT a.id FROM finals_attempts a
  WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course AND a.submitted_at IS NULL
    AND (a.deadline IS NULL OR a.deadline > ?)
  ORDER BY a.updated_at DESC, a.id DESC LIMIT 1) AS open_attempt_id,
  (SELECT a.id FROM finals_attempts a
    WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course AND a.submitted_at IS NOT NULL
    ORDER BY a.submitted_at DESC, a.id DESC LIMIT 1) AS latest_submitted_attempt_id,
  EXISTS(SELECT 1 FROM finals_attempts a WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course) AS has_attempts`;

const compactSummaryColumns = `e.id,e.title,e.status,e.revision,e.updated_at,e.summary_json,e.lease,e.lease_until, ${activeAttempt}`;

export function buildState(row: Pick<SavedRow, "state">): BuildState {
  const parsed = JSON.parse(row.state) as BuildState;
  if (parsed.objectiveFailures && typeof parsed.objectiveFailures === "object" && !Array.isArray(parsed.objectiveFailures)) {
    parsed.objectiveFailures = Object.fromEntries(Object.entries(parsed.objectiveFailures)
      .filter(([id, value]) => typeof id === "string" && Number.isInteger(value) && Number(value) >= 0)
      .map(([id, value]) => [id, Math.max(0, Number(value))]));
  } else {
    delete parsed.objectiveFailures;
  }
  if (Array.isArray(parsed.objectiveCooldowns)) {
    parsed.objectiveCooldowns = [...new Set(parsed.objectiveCooldowns.filter((id): id is string => typeof id === "string"))];
  } else {
    delete parsed.objectiveCooldowns;
  }
  if (parsed.objectiveProposalCounts && typeof parsed.objectiveProposalCounts === "object" && !Array.isArray(parsed.objectiveProposalCounts)) {
    parsed.objectiveProposalCounts = Object.fromEntries(Object.entries(parsed.objectiveProposalCounts)
      .filter(([id, value]) => typeof id === "string" && Number.isInteger(value) && Number(value) >= 0)
      .map(([id, value]) => [id, Math.max(0, Number(value))]));
  } else {
    delete parsed.objectiveProposalCounts;
  }
  const fallback = parsed.knowledgeFallback as (Partial<KnowledgeDemand> & { objectiveId?: unknown; count?: unknown }) | undefined;
  if (fallback && typeof fallback.objectiveId === "string" && Number.isInteger(fallback.count) && Number(fallback.count) > 0) {
    parsed.knowledgeFallback = {
      objectiveId: fallback.objectiveId,
      count: Number(fallback.count),
      failures: Number.isInteger(fallback.failures) ? Math.max(0, Number(fallback.failures)) : 0,
      createdAt: Number.isSafeInteger(fallback.createdAt) ? Number(fallback.createdAt) : 0,
    };
  } else {
    delete parsed.knowledgeFallback;
  }
  return parsed;
}

export function buildStoredSummary(state: BuildState): StoredSummary {
  const calculationsReady = state.questions.filter((item) => item.fields?.length).length;
  return {
    hasPending: Boolean(state.pending),
    settings: state.settings,
    issue: state.issue ?? null,
    ...(state.pause ? { pause: state.pause } : {}),
    readyCount: state.questions.length,
    calculationsReady,
    ...(state.providerFailure ? { providerFailure: state.providerFailure } : {}),
  };
}

export function serializeSummary(state: BuildState): string {
  return JSON.stringify(buildStoredSummary(state));
}

export function dedupEntryFromQuestion(question: Pick<Question, "stem" | "fields">): DedupEntry {
  if (question.fields?.length) {
    return { stem: question.stem, calcLabel: question.fields[0]?.label ?? "" };
  }
  return { stem: question.stem };
}

export function buildStoredDedup(state: BuildState): DedupEntry[] {
  return state.questions.map(dedupEntryFromQuestion);
}

export function serializeDedup(state: BuildState): string {
  return JSON.stringify(buildStoredDedup(state));
}

function parseStoredDedup(raw: string | null | undefined): DedupEntry[] | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const entries: DedupEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const record = item as { stem?: unknown; calcLabel?: unknown };
      if (typeof record.stem !== "string") return null;
      if (record.calcLabel !== undefined && typeof record.calcLabel !== "string") return null;
      entries.push(
        record.calcLabel !== undefined
          ? { stem: record.stem, calcLabel: record.calcLabel }
          : { stem: record.stem },
      );
    }
    return entries;
  } catch {
    return null;
  }
}

function parseStoredSummary(raw: string | null | undefined): StoredSummary | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredSummary> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      typeof parsed.hasPending !== "boolean" ||
      !parsed.settings ||
      typeof parsed.settings !== "object" ||
      Array.isArray(parsed.settings) ||
      typeof parsed.readyCount !== "number" ||
      typeof parsed.calculationsReady !== "number" ||
      (parsed.issue !== null && typeof parsed.issue !== "string")
    ) {
      return null;
    }
    return {
      hasPending: parsed.hasPending,
      settings: parsed.settings,
      issue: parsed.issue,
      ...(parsed.pause ? { pause: parsed.pause } : {}),
      readyCount: parsed.readyCount,
      calculationsReady: parsed.calculationsReady,
      ...(parsed.providerFailure ? { providerFailure: parsed.providerFailure } : {}),
    };
  } catch {
    return null;
  }
}

function summaryFromStored(row: SavedSummaryRow, summary: StoredSummary): CustomSummary {
  return {
    ...buildSummaryCoreFromStored(row.title, summary, row.status === "ready"),
    id: row.id,
    status: row.status,
    updatedAt: row.updated_at,
    revision: row.revision,
    openAttemptId: row.open_attempt_id ?? null,
    latestSubmittedAttemptId: row.latest_submitted_attempt_id ?? null,
    hasAttempts: Boolean(row.has_attempts),
  };
}

export function customSummary(row: SavedRow | SavedCompactRow): CustomSummary {
  const stored = parseStoredSummary(row.summary_json);
  if (stored) return summaryFromStored(row, stored);
  if (typeof row.state !== "string") {
    throw new FinalsError("This saved exam summary is unavailable.", 500);
  }
  return summaryFromStored(row, buildStoredSummary(buildState(row as SavedRow)));
}

function findSavedStatement(scope: SavedScope, id: string, now = Date.now()) {
  return db().prepare(`SELECT e.*, ${activeAttempt} FROM finals_custom_exams e
    WHERE e.id=? AND e.user_id=? AND e.course=? AND e.status<>'deleted'`).bind(now, id, scope.user, scope.course);
}

function findSavedSummaryStatement(scope: SavedScope, id: string, now = Date.now()) {
  return db().prepare(`SELECT ${compactSummaryColumns} FROM finals_custom_exams e
    WHERE e.id=? AND e.user_id=? AND e.course=? AND e.status<>'deleted'`).bind(now, id, scope.user, scope.course);
}

async function ensureSummaryRow(scope: SavedScope, row: SavedCompactRow): Promise<SavedCompactRow> {
  if (parseStoredSummary(row.summary_json) || typeof row.state === "string") return row;
  const fallback = await db().prepare(
    `SELECT state FROM finals_custom_exams WHERE id=? AND user_id=? AND course=? AND status<>'deleted'`,
  ).bind(row.id, scope.user, scope.course).first<{ state: string }>();
  if (!fallback) throw new FinalsError("This saved exam could not be found.", 404);
  return { ...row, state: fallback.state };
}

export async function findSaved(scope: SavedScope, id: string) {
  const row = await findSavedStatement(scope, id).first<SavedRow>();
  if (!row) throw new FinalsError("This saved exam could not be found.", 404);
  return row;
}

export async function findSavedSummary(scope: SavedScope, id: string) {
  const row = await findSavedSummaryStatement(scope, id).first<SavedCompactRow>();
  if (!row) throw new FinalsError("This saved exam could not be found.", 404);
  return ensureSummaryRow(scope, row);
}

// Attempts may still need the original question set for scoring and review.
export async function deleteSaved(scope: SavedScope, id: string, revision: number) {
  const where = "id=? AND user_id=? AND course=? AND revision=? AND lease_until<=?";
  const args = [id, scope.user, scope.course, revision, Date.now()];
  const [removed, retained] = await db().batch([
    db().prepare(`DELETE FROM finals_custom_exams WHERE ${where} AND status<>'deleted'
      AND NOT EXISTS (SELECT 1 FROM finals_attempts a WHERE a.custom_exam_id=finals_custom_exams.id
        AND a.course=finals_custom_exams.course AND a.user_id=finals_custom_exams.user_id)`).bind(...args),
    db().prepare(`UPDATE finals_custom_exams SET status='deleted',revision=revision+1 WHERE ${where} AND status='ready'`).bind(...args),
  ]);
  if (!removed.meta.changes && !retained.meta.changes)
    throw new FinalsError("This exam changed or is still building. Refresh and try again.", 409);
}

export async function listSaved(scope: SavedScope, offset = 0) {
  const result = await db().prepare(`SELECT e.id,e.title,e.status,e.revision,e.updated_at,e.summary_json, ${activeAttempt} FROM finals_custom_exams e
    WHERE e.user_id=? AND e.course=? AND e.status<>'deleted' ORDER BY e.updated_at DESC,e.id DESC LIMIT 31 OFFSET ?`)
    .bind(Date.now(), scope.user, scope.course, offset).all<SavedListRow>();
  const page = result.results.slice(0, 30);
  const parsed = page.map((row) => parseStoredSummary(row.summary_json));
  const missingIds = page.filter((_, index) => parsed[index] === null).map((row) => row.id);
  const fallbackStates = new Map<string, string>();
  if (missingIds.length) {
    const fallback = await db().prepare(`SELECT id,state FROM finals_custom_exams WHERE user_id=? AND course=? AND status<>'deleted'
      AND id IN (${missingIds.map(() => "?").join(",")})`)
      .bind(scope.user, scope.course, ...missingIds).all<{ id: string; state: string }>();
    for (const row of fallback.results) fallbackStates.set(row.id, row.state);
  }
  const exams: CustomSummary[] = [];
  for (let index = 0; index < page.length; index++) {
    const row = page[index];
    const summary = parsed[index];
    if (summary) {
      exams.push(summaryFromStored(row, summary));
      continue;
    }
    const state = fallbackStates.get(row.id);
    if (state !== undefined) {
      exams.push(customSummary({ ...row, state, lease: null, lease_until: 0 }));
    }
  }
  return { exams, more: result.results.length > 30 };
}

export async function createSaved(scope: SavedScope, id: string, title: string, state: BuildState): Promise<SavedCompactRow> {
  const now = Date.now();
  const status: CustomStatus = state.questions.length === state.settings.total ? "ready" : state.issue ? "paused" : "building";
  const [inserted, existing] = await db().batch([
    db().prepare(`INSERT INTO finals_custom_exams(id,user_id,course,title,status,updated_at,state,summary_json,dedup_json)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING
      RETURNING id,title,status,revision,updated_at,summary_json,lease,lease_until`)
      .bind(id, scope.user, scope.course, title, status, now, JSON.stringify(state), serializeSummary(state), serializeDedup(state)),
    findSavedSummaryStatement(scope, id, now),
  ]);
  const insertedRow = inserted.results[0] as unknown as SavedCompactRow | undefined;
  const row = (existing.results[0] as unknown as SavedCompactRow | undefined) ?? insertedRow;
  if (!row) throw new FinalsError("This saved exam could not be found.", 404);
  return insertedRow ? row : ensureSummaryRow(scope, row);
}

export async function setSavedStatus(
  scope: SavedScope, id: string, status: "paused" | "building", automatic = false, expectedRevision?: number,
): Promise<SavedCompactRow> {
  for (let cycle = 0; cycle < 4; cycle++) {
    const row = await findSaved(scope, id);
    if (row.status === "ready" || (row.status === status && status === "building")) return row;
    if (status === "paused" && row.status === "paused" && buildState(row).pause?.kind === "user") return row;
    if (expectedRevision !== undefined && cycle === 0 && row.revision !== expectedRevision) {
      expectedRevision = row.revision;
      continue;
    }
    let state = buildState(row);
    if (status === "paused") {
      state = applyUserPause(state);
    } else {
      if (automatic && (!state.pause || !["provider-throttled", "provider-output", "provider-access", "provider-timeout"].includes(state.pause.kind))) return row;
      if (automatic && (state.pause?.kind === "user" || state.pause?.kind === "focus-changed")) return row;
      if (isRetryBlocked(state.pause)) return row;
      state = resetPausedBuildState(state);
    }
    const serializedState = JSON.stringify(state);
    const serializedSummary = serializeSummary(state);
    const serializedDedup = serializeDedup(state);
    const now = Date.now();
    const updated = status === "paused"
      ? await db().prepare(`UPDATE finals_custom_exams e SET status='paused',state=?,summary_json=?,dedup_json=?,updated_at=?,revision=revision+1
          WHERE e.id=? AND e.user_id=? AND e.course=? AND e.status IN ('building','paused') AND e.revision=?
          RETURNING ${compactSummaryColumns}`)
        .bind(serializedState, serializedSummary, serializedDedup, now, id, scope.user, scope.course, row.revision, now).first<SavedCompactRow>()
      : await db().prepare(`UPDATE finals_custom_exams e SET status='building',state=?,summary_json=?,dedup_json=?,updated_at=?,revision=revision+1
          WHERE e.id=? AND e.user_id=? AND e.course=? AND e.status='paused' AND e.revision=?
          RETURNING ${compactSummaryColumns}`)
        .bind(serializedState, serializedSummary, serializedDedup, now, id, scope.user, scope.course, row.revision, now).first<SavedCompactRow>();
    if (updated) return updated;
    expectedRevision = undefined;
  }
  return findSavedSummary(scope, id);
}

export async function renameSaved(scope: SavedScope, id: string, title: string): Promise<SavedCompactRow> {
  const now = Date.now();
  const row = await db().prepare(`UPDATE finals_custom_exams e SET title=?,updated_at=?
    WHERE e.id=? AND e.user_id=? AND e.course=? AND e.status<>'deleted'
    RETURNING ${compactSummaryColumns}`)
    .bind(title, now, id, scope.user, scope.course, now).first<SavedCompactRow>();
  if (!row) throw new FinalsError("This saved exam could not be found.", 404);
  return ensureSummaryRow(scope, row);
}

export async function claimSaved(scope: SavedScope, id: string, token: string, revision?: number, clientTabId?: string) {
  const now = Date.now();
  const lease = encodeLeaseToken(clientTabId, token);
  return db().prepare(`UPDATE finals_custom_exams SET lease=?,lease_until=?
    WHERE id=? AND user_id=? AND course=? AND status='building' AND (lease IS NULL OR lease_until<=?)
      AND (? IS NULL OR revision=?) RETURNING *`)
    .bind(lease, now + 105_000, id, scope.user, scope.course, now, revision ?? null, revision ?? null).first<SavedRow>();
}

export async function finishSaved(scope: SavedScope, row: SavedRow, token: string, state: BuildState, status: CustomStatus) {
  const json = JSON.stringify(state);
  if (new TextEncoder().encode(json).byteLength > 900_000) throw new FinalsError("This build is too large to save.", 422);
  const now = Date.now();
  const [updated, current] = await db().batch([
    db().prepare(`UPDATE finals_custom_exams e SET state=?,summary_json=?,dedup_json=?,status=?,lease=NULL,lease_until=0,updated_at=?,revision=revision+1
      WHERE e.id=? AND e.user_id=? AND e.course=? AND e.revision=? AND e.lease=? AND e.status='building'
      RETURNING ${compactSummaryColumns}`)
      .bind(json, serializeSummary(state), serializeDedup(state), status, now, row.id, scope.user, scope.course, row.revision, token, now),
    findSavedSummaryStatement(scope, row.id, now),
  ]);
  const committedRow = updated.results[0] as unknown as SavedCompactRow | undefined;
  const saved = committedRow ?? (current.results[0] as unknown as SavedCompactRow | undefined);
  if (!saved) throw new FinalsError("This saved exam could not be found.", 404);
  return { row: committedRow ? saved : await ensureSummaryRow(scope, saved), committed: Boolean(committedRow) };
}

export async function releaseSaved(scope: SavedScope, id: string, token: string) {
  await db().prepare("UPDATE finals_custom_exams SET lease=NULL,lease_until=0 WHERE id=? AND user_id=? AND course=? AND lease=?")
    .bind(id, scope.user, scope.course, token).run();
}

export async function finalizeSavedPartial(scope: SavedScope, id: string, revision: number): Promise<SavedCompactRow> {
  const row = await findSaved(scope, id);
  if (row.revision !== revision)
    throw new FinalsError("This exam changed. Refresh and try again.", 409);
  const original = buildState(row);
  assertShortenableDraft(original, row.status);
  const state = copyExam(original.settings, original.questions);
  const json = JSON.stringify(state);
  if (new TextEncoder().encode(json).byteLength > 900_000)
    throw new FinalsError("This build is too large to save.", 422);
  const now = Date.now();
  const updated = await db().prepare(`UPDATE finals_custom_exams e
    SET state=?,summary_json=?,dedup_json=?,status='ready',lease=NULL,lease_until=0,updated_at=?,revision=revision+1
    WHERE e.id=? AND e.user_id=? AND e.course=? AND e.status IN ('building','paused')
      AND e.revision=? AND (e.lease IS NULL OR e.lease_until<=?)
    RETURNING ${compactSummaryColumns}`)
    .bind(json, serializeSummary(state), serializeDedup(state), now, id, scope.user, scope.course, revision, now, now)
    .first<SavedCompactRow>();
  if (!updated)
    throw new FinalsError("This exam changed or is still building. Refresh and try again.", 409);
  return updated;
}

export async function readySet(scope: SavedScope, id: string) {
  const row = await findSaved(scope, id);
  if (row.status !== "ready") throw new FinalsError("Finish building this exam before starting an attempt.", 409);
  const { questions, settings } = buildState(row);
  return { title: row.title, questions, settings };
}

export async function readySets(scope: SavedScope, ids: string[]) {
  const unique = [...new Set(ids)];
  const entries = new Map<string, Question[]>();
  if (!unique.length) return entries;
  const statements = [];
  for (let start = 0; start < unique.length; start += 50) {
    const chunk = unique.slice(start, start + 50);
    statements.push(
      db().prepare(`SELECT id, state FROM finals_custom_exams WHERE user_id=? AND course=? AND status IN ('ready','deleted')
        AND id IN (${chunk.map(() => "?").join(",")})`).bind(scope.user, scope.course, ...chunk),
    );
  }
  for (let offset = 0; offset < statements.length; offset += 500) {
    const batches = await db().batch<Pick<SavedRow, "id" | "state">>(statements.slice(offset, offset + 500));
    for (const { results } of batches) {
      for (const row of results) entries.set(row.id, buildState(row).questions);
    }
  }
  return entries;
}

export async function previousQuestions(scope: SavedScope, except: string): Promise<DedupEntry[]> {
  const rows = await db().prepare(`SELECT id,dedup_json FROM finals_custom_exams WHERE user_id=? AND course=?
    AND status='ready' AND id<>? ORDER BY updated_at DESC LIMIT 10`)
    .bind(scope.user, scope.course, except).all<{ id: string; dedup_json: string | null }>();
  const parsed = rows.results.map((row) => parseStoredDedup(row.dedup_json));
  const missingIds = rows.results.filter((_, index) => parsed[index] === null).map((row) => row.id);
  const fallbackEntries = new Map<string, DedupEntry[]>();
  if (missingIds.length) {
    const fallback = await db().prepare(`SELECT id,state FROM finals_custom_exams WHERE user_id=? AND course=?
      AND status='ready' AND id IN (${missingIds.map(() => "?").join(",")})`)
      .bind(scope.user, scope.course, ...missingIds).all<{ id: string; state: string }>();
    for (const row of fallback.results) {
      fallbackEntries.set(row.id, buildStoredDedup(JSON.parse(row.state) as BuildState));
    }
  }
  const entries: DedupEntry[] = [];
  for (let index = 0; index < rows.results.length; index++) {
    const dedup = parsed[index];
    if (dedup) {
      entries.push(...dedup);
      continue;
    }
    const fallback = fallbackEntries.get(rows.results[index].id);
    if (fallback) entries.push(...fallback);
  }
  return entries;
}
