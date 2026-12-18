import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE finals_question_reports (
    id TEXT PRIMARY KEY NOT NULL,
    course TEXT NOT NULL,
    subject TEXT NOT NULL,
    question_id TEXT NOT NULL,
    reporter_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    based_on TEXT NOT NULL,
    category TEXT NOT NULL,
    status TEXT NOT NULL,
    lease TEXT,
    lease_until INTEGER DEFAULT 0 NOT NULL,
    detail TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE finals_report_snapshots (
    report_id TEXT PRIMARY KEY NOT NULL,
    item TEXT NOT NULL
  );
  CREATE TABLE finals_report_proposals (
    report_id TEXT PRIMARY KEY NOT NULL,
    proposal TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE finals_question_corrections (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL,
    course TEXT NOT NULL,
    subject TEXT NOT NULL,
    question_id TEXT NOT NULL,
    previous_revision TEXT NOT NULL,
    report_id TEXT,
    prior TEXT NOT NULL,
    revision TEXT NOT NULL,
    proofs TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

let executedBatches = 0;

function validateForStudyBatch(sql: string, values: unknown[]) {
  const trimmed = sql.trim();
  assert.match(
    trimmed,
    /^(select|insert into|update|delete from|with)\s/i,
    `SQL must start with allowed study_batch verb: ${trimmed}`,
  );
  assert.equal(
    /(;|--|\/\*)/.test(trimmed),
    false,
    `SQL must not contain forbidden tokens (; -- /*): ${trimmed}`,
  );
  assert.match(
    trimmed,
    /\b(finals_[a-z_]+|chat_[a-z_]+)\b/i,
    `SQL must reference a study table: ${trimmed}`,
  );
  const placeholderCount = (trimmed.match(/\?/g) ?? []).length;
  assert.equal(placeholderCount, values.length, "Placeholder count must match bound parameters");
}

class MockStatement {
  constructor(
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new MockStatement(this.sql, args);
  }
  async all<T = Record<string, unknown>>() {
    return (await mockBatch<T>([this]))[0];
  }
  run<T = Record<string, unknown>>() {
    return this.all<T>();
  }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = (await this.all<T>()).results[0];
    return column ? ((row as Record<string, T>)?.[column] ?? null) : (row ?? null);
  }
}

async function mockBatch<T = Record<string, unknown>>(items: MockStatement[]) {
  if (!items.length) return [];
  executedBatches++;
  sqlite.exec("BEGIN");
  try {
    const results = items.map((item) => {
      validateForStudyBatch(item.sql, item.values);
      const stmt = sqlite.prepare(item.sql);
      const bound = item.values as (string | number | null)[];
      if (/^\s*(select|with)\b/i.test(item.sql) || /\breturning\b/i.test(item.sql)) {
        const rows = stmt.all(...bound) as T[];
        return { results: rows, meta: { changes: rows.length }, success: true };
      }
      const info = stmt.run(...bound);
      return { results: [] as T[], meta: { changes: Number(info.changes) }, success: true };
    });
    sqlite.exec("COMMIT");
    return results;
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
}

(globalThis as Record<string, unknown>).__TEST_STUDY_DB__ = {
  prepare: (sql: string) => new MockStatement(sql),
  batch: mockBatch,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "test:cloudflare-workers", shortCircuit: true };
    }
    if (specifier === "next/headers") {
      return { url: "test:next-headers", shortCircuit: true };
    }
    if (specifier === "@/db" || specifier.endsWith("/db/index.ts")) {
      return { url: "test:study-db", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "test:cloudflare-workers") {
      return { format: "module", source: "export const env = {};", shortCircuit: true };
    }
    if (url === "test:next-headers") {
      return {
        format: "module",
        source:
          "export async function cookies() { return { get: () => undefined }; } export async function headers() { return new Headers(); }",
        shortCircuit: true,
      };
    }
    if (url === "test:study-db") {
      return {
        format: "module",
        source:
          "export const study = globalThis.__TEST_STUDY_DB__; export function database() { throw new Error('unused'); }",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { pruneResolvedReportArtifacts, REPORT_ARTIFACT_RETENTION_MS } = await import(
  "../lib/finals/question-reports"
);
const { runStorageGcSweep } = await import("../lib/finals/storage-gc");

function resetTables() {
  sqlite.exec(`
    DELETE FROM finals_report_snapshots;
    DELETE FROM finals_report_proposals;
    DELETE FROM finals_question_corrections;
    DELETE FROM finals_question_reports;
  `);
}

function insertReport(id: string, status: string, updatedAt: number) {
  sqlite
    .prepare(
      `INSERT INTO finals_question_reports
        (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,created_at,updated_at)
       VALUES (?,'pharmacokinetics','','q1','u1','a1','orig','answer_key',?,?,?)`,
    )
    .run(id, status, updatedAt, updatedAt);
}

function insertSnapshot(reportId: string) {
  sqlite
    .prepare("INSERT INTO finals_report_snapshots (report_id, item) VALUES (?, ?)")
    .run(reportId, JSON.stringify({ question: { id: "q1" }, feedback: { answer: "A" } }));
}

function insertProposal(reportId: string, createdAt: number) {
  sqlite
    .prepare("INSERT INTO finals_report_proposals (report_id, proposal, created_at) VALUES (?, ?, ?)")
    .run(reportId, JSON.stringify({ basedOn: "orig" }), createdAt);
}

function insertCorrection(id: string, reportId: string, createdAt: number) {
  sqlite
    .prepare(
      `INSERT INTO finals_question_corrections
        (id,course,subject,question_id,previous_revision,report_id,prior,revision,proofs,created_at)
       VALUES (?,'pharmacokinetics','','q1','orig',?,'{}','{}','[]',?)`,
    )
    .run(id, reportId, createdAt);
}

function listIds(table: "finals_report_snapshots" | "finals_report_proposals" | "finals_question_corrections") {
  const column = table === "finals_question_corrections" ? "id" : "report_id";
  const rows = sqlite.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY ${column} ASC`).all() as {
    id: string;
  }[];
  return rows.map((row) => row.id);
}

// 1. Verify active and needs_owner reports are never deleted, recent terminal reports are kept,
//    and expired terminal + orphaned artifacts are deleted while preserving audit corrections.
{
  resetTables();
  const DAY = 24 * 60 * 60 * 1000;
  const now = 1_800_000_000_000;
  const retentionMs = 30 * DAY;
  const cutoff = now - retentionMs;

  // Protected non-terminal reports (very old: updated_at = 1)
  for (const [id, status] of [
    ["r-pending", "pending"],
    ["r-reviewing", "reviewing"],
    ["r-needs-owner", "needs_owner"],
  ] as const) {
    insertReport(id, status, 1);
    insertSnapshot(id);
    insertProposal(id, 1);
  }

  // Recent terminal reports (1 ms newer than cutoff -> must be kept)
  for (const [id, status] of [
    ["r-corrected-recent", "corrected"],
    ["r-no-change-recent", "no_change"],
    ["r-rolled-back-recent", "rolled_back"],
  ] as const) {
    insertReport(id, status, cutoff + 1);
    insertSnapshot(id);
    insertProposal(id, cutoff + 1);
  }

  // Expired terminal reports (at cutoff and older -> must be pruned)
  insertReport("r-corrected-exact", "corrected", cutoff);
  insertSnapshot("r-corrected-exact");
  insertProposal("r-corrected-exact", cutoff);
  insertCorrection("corr-1", "r-corrected-exact", cutoff);

  insertReport("r-no-change-old", "no_change", cutoff - DAY);
  insertSnapshot("r-no-change-old");
  insertProposal("r-no-change-old", cutoff - DAY);

  insertReport("r-rolled-back-old", "rolled_back", cutoff - 10 * DAY);
  insertSnapshot("r-rolled-back-old");
  insertProposal("r-rolled-back-old", cutoff - 10 * DAY);
  insertCorrection("corr-2", "r-rolled-back-old", cutoff - 10 * DAY);

  // Orphaned snapshot & proposal (no parent row in finals_question_reports -> must be pruned)
  insertSnapshot("r-orphan-snap");
  insertProposal("r-orphan-prop", 1);

  const result = await pruneResolvedReportArtifacts(now, retentionMs, 100);
  assert.deepEqual(result, { snapshotsDeleted: 4, proposalsDeleted: 4 });

  const expectedRemaining = [
    "r-corrected-recent",
    "r-needs-owner",
    "r-no-change-recent",
    "r-pending",
    "r-reviewing",
    "r-rolled-back-recent",
  ];
  assert.deepEqual(listIds("finals_report_snapshots"), expectedRemaining);
  assert.deepEqual(listIds("finals_report_proposals"), expectedRemaining);
  assert.deepEqual(listIds("finals_question_corrections"), ["corr-1", "corr-2"]);
}

// 2. Verify bounded batching with limit parameter (oldest / orphaned first)
{
  resetTables();
  const now = 1_800_000_000_000;
  const retentionMs = 1_000;

  insertSnapshot("0-orphan");
  insertProposal("0-orphan", 1);
  for (let i = 1; i <= 4; i++) {
    const id = `${i}-old`;
    insertReport(id, "corrected", now - retentionMs - (5 - i) * 100);
    insertSnapshot(id);
    insertProposal(id, 1);
  }
  insertReport("9-needs-owner", "needs_owner", 1);
  insertSnapshot("9-needs-owner");
  insertProposal("9-needs-owner", 1);

  assert.deepEqual(await pruneResolvedReportArtifacts(now, retentionMs, 2), {
    snapshotsDeleted: 2,
    proposalsDeleted: 2,
  });
  assert.deepEqual(listIds("finals_report_snapshots"), ["2-old", "3-old", "4-old", "9-needs-owner"]);
  assert.deepEqual(listIds("finals_report_proposals"), ["2-old", "3-old", "4-old", "9-needs-owner"]);

  assert.deepEqual(await pruneResolvedReportArtifacts(now, retentionMs, 2), {
    snapshotsDeleted: 2,
    proposalsDeleted: 2,
  });
  assert.deepEqual(listIds("finals_report_snapshots"), ["4-old", "9-needs-owner"]);
  assert.deepEqual(listIds("finals_report_proposals"), ["4-old", "9-needs-owner"]);

  assert.deepEqual(await pruneResolvedReportArtifacts(now, retentionMs, 2), {
    snapshotsDeleted: 1,
    proposalsDeleted: 1,
  });
  assert.deepEqual(listIds("finals_report_snapshots"), ["9-needs-owner"]);
  assert.deepEqual(listIds("finals_report_proposals"), ["9-needs-owner"]);

  assert.deepEqual(await pruneResolvedReportArtifacts(now, retentionMs, 2), {
    snapshotsDeleted: 0,
    proposalsDeleted: 0,
  });
}

// 3. Verify zero/negative limit is a no-op without hitting the database
{
  const before = executedBatches;
  assert.deepEqual(await pruneResolvedReportArtifacts(Date.now(), 1000, 0), {
    snapshotsDeleted: 0,
    proposalsDeleted: 0,
  });
  assert.deepEqual(await pruneResolvedReportArtifacts(Date.now(), 1000, -10), {
    snapshotsDeleted: 0,
    proposalsDeleted: 0,
  });
  assert.equal(executedBatches, before);
}

// 4. Verify runStorageGcSweep uses the 30-day retention window by default
{
  resetTables();
  const DAY = 24 * 60 * 60 * 1000;
  assert.equal(REPORT_ARTIFACT_RETENTION_MS, 30 * DAY);
  const now = 1_800_000_000_000;

  insertReport("gc-old-corrected", "corrected", now - 31 * DAY);
  insertSnapshot("gc-old-corrected");
  insertProposal("gc-old-corrected", now - 31 * DAY);
  insertCorrection("gc-corr-1", "gc-old-corrected", now - 31 * DAY);

  insertReport("gc-recent-corrected", "corrected", now - 29 * DAY);
  insertSnapshot("gc-recent-corrected");
  insertProposal("gc-recent-corrected", now - 29 * DAY);

  insertReport("gc-old-needs-owner", "needs_owner", now - 90 * DAY);
  insertSnapshot("gc-old-needs-owner");
  insertProposal("gc-old-needs-owner", now - 90 * DAY);

  const sweep = await runStorageGcSweep(now);
  assert.deepEqual(sweep, {
    reportArtifacts: { snapshotsDeleted: 1, proposalsDeleted: 1 },
  });
  assert.deepEqual(listIds("finals_report_snapshots"), ["gc-old-needs-owner", "gc-recent-corrected"]);
  assert.deepEqual(listIds("finals_report_proposals"), ["gc-old-needs-owner", "gc-recent-corrected"]);
  assert.deepEqual(listIds("finals_question_corrections"), ["gc-corr-1"]);
}

console.log("Report artifact pruning and storage GC sweep checks passed.");
