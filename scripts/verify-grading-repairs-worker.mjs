import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";

let db;
const supabase = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/auth/v1/user") {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
    if (!token) {
      res.statusCode = 401;
      res.end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }
    res.end(JSON.stringify({
      id: token,
      email: token + "@sites.test",
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: { oucop_admin: token === "owner" },
    }));
    return;
  }
  if (url.pathname === "/rest/v1/rpc/study_batch" && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { statements } = JSON.parse(raw);
    const out = [];
    for (const { query, args } of statements) {
      const params = [];
      const sqlite = query
        .replace(/jsonb_array_elements_text\(state::jsonb->'questionIds'\)/g, "json_each(state, '$.questionIds')")
        .replace(/jsonb_array_elements_text\(\((\$1->>\d+)\)::jsonb\)/g, "json_each(($1))")
        .replace(/GREATEST\(/g, "MAX(")
        .replace(/LEAST\(/g, "MIN(")
        .replace(/\(\$1->>?(\d+)\)(?:::bigint)?/g, (_, idx) => {
          params.push(args[Number(idx)]);
          return "?";
        });
      const result = await db.prepare(sqlite).bind(...params).all();
      out.push({ results: result.results ?? [], meta: { changes: result.meta?.changes ?? 0 }, success: true });
    }
    res.end(JSON.stringify(out));
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ message: "Not found" }));
});
await new Promise((resolveListen) => supabase.listen(0, "127.0.0.1", resolveListen));
const supabasePort = supabase.address().port;

const server = resolve("dist/server");
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: resolve(server, file) })),
  modulesRoot: server, compatibilityDate: "2026-05-15", compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "grading-fixture" }, r2Buckets: ["BUCKET"],
  bindings: {
    GUIDED_LEARNING_OWNER_ID: "owner",
    SUPABASE_URL: `http://127.0.0.1:${supabasePort}`,
    SUPABASE_SECRET_KEY: "test-secret",
  },
});

async function call(path, body, status = 200, user = "learner") {
  const response = await worker.dispatchFetch("http://localhost" + path, {
    method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      Cookie: `oucop_access=${user}`,
      "oai-authenticated-user-id": user,
      "oai-authenticated-user-email": user + "@sites.test",
    },
  });
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  return data;
}

try {
  db = await worker.getD1Database("DB");
  for (const file of ["0004_finals_hub.sql", "0005_custom_exams.sql", "0006_keen_spyke.sql", "0007_groovy_warbound.sql"]) {
    const sql = await readFile(new URL("../drizzle/" + file, import.meta.url), "utf8");
    await db.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean).map((part) => db.prepare(part)));
  }
  const php = "/api/finals/public-health-policy";
  const qid = "php-v1-q11";
  const questions = JSON.parse(await readFile(new URL("../data/public-health-policy.json", import.meta.url), "utf8")).exams.V1;
  const snapshot = [{ ...questions.find((question) => question.id === qid), answer: "B" }];
  const cases = [];
  const corrected = "C";
  const wrong = "B";
  for (const answer of ["A", wrong, corrected, null]) {
    const id = crypto.randomUUID();
    const state = { questionIds: [qid], answers: answer ? { [qid]: answer } : {}, checked: [], flags: [], cursor: 0,
      requiredFields: { [qid]: [] }, ...(answer === wrong ? { snapshot } : {}) };
    await db.prepare(`INSERT INTO finals_attempts
      (id,user_id,course,version,title,mode,created_at,updated_at,submitted_at,score,state)
      VALUES (?,'learner','public-health-policy','V1','Older result','exam',1,2,2,?,?)`)
      .bind(id, Number(answer === wrong), JSON.stringify(state)).run();
    cases.push({ id, expected: Number(answer === corrected) });
  }
  const admin = "/api/finals-admin?action=regrade-php-q11";
  await call(admin, {}, 403);
  const first = await call(php + "?view=attempt&id=" + cases[0].id);
  assert.equal(first.score, 0);
  assert.equal((await call(admin, {}, 200, "owner")).updated, 3);
  assert.equal((await call(admin, {}, 200, "owner")).updated, 0);
  const history = await call(php + "?view=attempts");
  for (const { id, expected } of cases) {
    const result = await call(php + "?view=attempt&id=" + id);
    assert.equal(result.feedback[qid].answer, corrected);
    assert.equal(result.score, expected);
    assert.equal(history.attempts.find((item) => item.id === id).score, expected);
    assert.equal(result.submittedAt, 2);
    assert.equal(result.updatedAt, 2);
  }

  async function seedStaleReview({ user, answer, missed, flagged, dueAt }) {
    const id = crypto.randomUUID();
    const state = {
      questionIds: [qid], answers: { [qid]: answer }, checked: [], flags: flagged ? [qid] : [], cursor: 0,
      requiredFields: { [qid]: [] }, snapshot,
    };
    await db.batch([
      db.prepare(`INSERT INTO finals_attempts
        (id,user_id,course,version,title,mode,created_at,updated_at,submitted_at,score,state,review_synced)
        VALUES (?,?,'public-health-policy','V1','Older review','exam',1,2,2,?,?,1)`)
        .bind(id, user, Number(answer === wrong), JSON.stringify(state)),
      db.prepare(`INSERT INTO finals_review_state
        (user_id,course,question_id,attempt_id,flagged,explicit_flag,missed,due_at,due_from_flag,streak,last_submission_at,last_submission_id)
        VALUES (?,'public-health-policy',?,?,?,0,?,?,0,0,2,?)`)
        .bind(user, qid, id, flagged, missed, dueAt, id),
    ]);
    return id;
  }
  const reviewRowFor = (user) => db.prepare(
    "SELECT missed,flagged,due_at FROM finals_review_state WHERE user_id=? AND course='public-health-policy' AND question_id=?",
  ).bind(user, qid).first();

  await seedStaleReview({ user: "review-c", answer: corrected, missed: 1, flagged: 0, dueAt: 2 });
  const reviewC = await call(php + "?view=review", undefined, 200, "review-c");
  assert.equal(reviewC.items.length, 0);
  assert.equal(reviewC.dueCount, 0);
  assert.deepEqual(await reviewRowFor("review-c"), { missed: 0, flagged: 0, due_at: null });

  await seedStaleReview({ user: "review-b", answer: wrong, missed: 0, flagged: 0, dueAt: null });
  const reviewB = await call(php + "?view=review", undefined, 200, "review-b");
  assert.equal(reviewB.items.length, 1);
  assert.equal(reviewB.items[0].id, qid);
  assert.equal(reviewB.items[0].missed, true);
  assert.equal(reviewB.dueCount, 1);
  const rowB = await reviewRowFor("review-b");
  assert.equal(rowB.missed, 1);
  assert.ok(typeof rowB.due_at === "number" && rowB.due_at > 0);

  await seedStaleReview({ user: "review-flagged", answer: corrected, missed: 1, flagged: 1, dueAt: 2 });
  const reviewFlagged = await call(php + "?view=review", undefined, 200, "review-flagged");
  assert.equal(reviewFlagged.items.length, 1);
  assert.equal(reviewFlagged.items[0].id, qid);
  assert.equal(reviewFlagged.items[0].missed, false);
  assert.equal(reviewFlagged.items[0].flagged, true);
  assert.equal(reviewFlagged.dueCount, 1);
  assert.deepEqual(await reviewRowFor("review-flagged"), { missed: 0, flagged: 1, due_at: 2 });

  const pk = "/api/finals/pharmacokinetics";
  const id = crypto.randomUUID();
  const start = await call(pk, { action: "start", id, version: "V1", mode: "study" });
  const question = start.questions.find((item) => item.fields?.length > 1);
  const partial = { [question.fields[0].id]: "1" };
  const data = await call(pk, { action: "save", id, revision: start.revision, qid: question.id, answer: partial });
  await call(pk, { action: "save", id, revision: data.revision, qid: question.id, check: true }, 400);
  const saved = await call(pk + "?view=attempt&id=" + id);
  assert.deepEqual(saved.answers[question.id], partial);
  assert.equal(saved.feedback[question.id], undefined);
  const answer = Object.fromEntries(question.fields.map(({ id }) => [id, "1"]));
  const complete = await call(pk, { action: "save", id, revision: saved.revision, qid: question.id, check: true, answer });
  assert.ok(complete.feedback[question.id]);
  console.log("Historical score repair, review refresh, owner authorization, and complete written-answer checks passed.");
} finally {
  supabase.close();
  await worker.dispose();
}
