import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { courseQuestionBank } from "./fixture-course-bank.mjs";

const sqlite = new DatabaseSync(":memory:");

function translateSql(sql) {
  return sql
    .replace(/jsonb_array_elements_text\(\?::jsonb\)/g, "json_each(?)")
    .replace(/jsonb_array_elements\(\?::jsonb\)/g, "json_each(?)")
    .replace(/::jsonb/g, "")
    .replace(/::bigint/g, "")
    .replace(/\bLEAST\(/gi, "min(")
    .replace(/\bGREATEST\(/gi, "max(");
}

function executeStatement(query, args = []) {
  let bound = [];
  let sql = query;
  if (query.includes("$1->")) {
    sql = query.replace(
      /\(\$1->>(\d+)\)(?:::bigint)?|\(\$1->(\d+)\)/g,
      (_, textIndex, jsonIndex) => {
        const raw = args[Number(textIndex ?? jsonIndex)];
        bound.push(Array.isArray(raw) ? JSON.stringify(raw) : raw ?? null);
        return "?";
      },
    );
  } else {
    bound = args.map((value) => value === undefined ? null : Array.isArray(value) ? JSON.stringify(value) : value);
  }
  sql = translateSql(sql).trim();
  const stmt = sqlite.prepare(sql);
  if (/^(select|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
    const rows = stmt.all(...bound);
    return { results: rows, meta: { changes: rows.length }, success: true };
  }
  const info = stmt.run(...bound);
  return { results: [], meta: { changes: Number(info.changes ?? 0) }, success: true };
}

function runStudyBatch(statements, gate = null) {
  if (statements.length > 500) throw new Error("Batch too large");
  const out = [];
  sqlite.exec("BEGIN");
  try {
    let gatePassed = true;
    if (gate != null) {
      const gateResult = executeStatement(gate.query, gate.args);
      gatePassed = gateResult.results.length > 0;
    }
    for (const { query, args } of statements) {
      if (!gatePassed && !/^\s*select\s/i.test(query)) {
        out.push({ results: [], meta: { changes: 0 }, success: true });
        continue;
      }
      out.push(executeStatement(query, args));
    }
    sqlite.exec("COMMIT");
    return out;
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
}

class Statement {
  constructor(sql, values = []) {
    this.sql = sql;
    this.values = values;
  }
  bind(...args) {
    return new Statement(this.sql, args);
  }
  async all() {
    return executeStatement(this.sql, this.values);
  }
  run() {
    return this.all();
  }
  async first(column) {
    const row = (await this.all()).results[0];
    return column ? (row?.[column] ?? null) : (row ?? null);
  }
}

const database = { prepare: (sql) => new Statement(sql) };

export async function createGuestStudyFixture() {
  let beforeStudyBatch = null;
  for (const file of (await readdir(new URL("../drizzle/", import.meta.url))).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL("../drizzle/" + file, import.meta.url), "utf8");
    for (const statement of sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)) {
      sqlite.exec(statement);
    }
  }
  const customExamCols = new Set(
    sqlite.prepare("PRAGMA table_info(finals_custom_exams)").all().map((col) => col.name),
  );
  if (!customExamCols.has("summary_json")) {
    sqlite.exec("ALTER TABLE finals_custom_exams ADD COLUMN summary_json TEXT");
  }
  if (!customExamCols.has("dedup_json")) {
    sqlite.exec("ALTER TABLE finals_custom_exams ADD COLUMN dedup_json TEXT");
  }
  const attemptCols = new Set(
    sqlite.prepare("PRAGMA table_info(finals_attempts)").all().map((col) => col.name),
  );
  if (!attemptCols.has("review_summary_json")) {
    sqlite.exec("ALTER TABLE finals_attempts ADD COLUMN review_summary_json TEXT");
  }
  if (!attemptCols.has("correction_seq")) {
    sqlite.exec("ALTER TABLE finals_attempts ADD COLUMN correction_seq INTEGER");
  }
  return {
    sqlite,
    database,
    bindings: {
      SUPABASE_URL: "https://supabase.test.local",
      SUPABASE_SECRET_KEY: "test-secret-key",
      SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
    },
    setBeforeStudyBatch(hook) {
      beforeStudyBatch = hook;
    },
    async outboundService(request) {
      const url = new URL(request.url);
      if (url.pathname === "/rest/v1/rpc/study_batch") {
        const { statements, gate = null } = await request.json();
        if (beforeStudyBatch) await beforeStudyBatch(statements);
        return Response.json(runStudyBatch(statements, gate));
      }
      if (url.pathname === "/rest/v1/rpc/course_question_bank") {
        const { course_id: course, exam_version: version } = await request.json();
        return Response.json(await courseQuestionBank(course, version));
      }
      if (url.pathname === "/auth/v1/user") {
        const auth = request.headers.get("authorization") ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        const user = token.endsWith("-token") ? token.slice(0, -6) : "";
        if (user) {
          return Response.json({
            id: user,
            email: user + "@sites.test",
            email_confirmed_at: "2026-01-01T00:00:00Z",
            app_metadata: {},
          });
        }
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      throw new Error("Unexpected outbound request: " + request.url);
    },
  };
}
