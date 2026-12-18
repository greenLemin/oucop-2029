import {seedTeaching} from "./fixture-course.mjs";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
let providerCalls = 0;
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "ai-admission-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    STUDY_AI_API_KEY: "fixture-token", GUIDED_LEARNING_TEXT_MODEL: "fixture-model",
    FINALS_AI_ALTERNATE_ENABLED: "false", FINALS_AI_USER_PER_MINUTE: "1",
    FINALS_AI_USER_CONCURRENT: "5", FINALS_AI_GLOBAL_PER_MINUTE: "100",
  },
  async outboundService(request) {
    providerCalls++;
    const { messages } = await request.json();
    const input = JSON.parse(messages[1].content);
    const output = input.task?.startsWith("Write ")
      ? { items: [{ stem: "Which classroom card is the marked reference?", options: [
        "Blue classroom card", "Red classroom card", "Green classroom card", "Purple classroom card",
      ], answer: 0, citation: input.evidence[0][0] }] }
      : { items: [{ i: 0, decision: "verified", answer: "A", confidence: 0.99,
        rationale: "The foundational concept has one unambiguous correct answer.", }] };
    const content = JSON.stringify(output);
    return new Response(
      `data: ${JSON.stringify({ id: "admission-fixture", choices: [{ delta: { content }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ id: "admission-fixture", choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );
  },
});

// Seed a teaching page so a cold Worker makes a provider call.
const endpoint = "http://localhost/api/finals/pharmaceutical-care-i-health-module/custom-exams";
const headers = {
  "Content-Type": "application/json",
  "oai-authenticated-user-id": "admission-student",
  "oai-authenticated-user-email": "admission-student@sites.test",
};
const post = async (payload) => {
  const response = await worker.dispatchFetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload) });
  const text = await response.text();
  return { response, text, body: text ? JSON.parse(text) : undefined };
};

try {
  const database = await worker.getD1Database("DB");
  for (const migration of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_").sort()) {
    const sql = await readFile(new URL("../drizzle/" + migration, import.meta.url), "utf8");
    await database.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean).map((part) => database.prepare(part)));
  }
  const indexes = await database.prepare(`SELECT name FROM sqlite_master WHERE type='index'
    AND name IN ('finals_ai_admission_expires','finals_ai_active_expires')`).all();
  assert.deepEqual(
    indexes.results.map((row) => row.name).sort(),
    ["finals_ai_active_expires", "finals_ai_admission_expires"],
    "migrations must create leading expires_at indexes for AI admission cleanup",
  );
  const admissionPlan = await database.prepare("EXPLAIN QUERY PLAN DELETE FROM finals_ai_admissions WHERE expires_at<=?").bind(1).all();
  const admissionDetails = admissionPlan.results.map((row) => String(row.detail ?? "")).join(" | ");
  assert.match(admissionDetails, /\bSEARCH\b.*finals_ai_admission_expires/, `Expected index SEARCH on finals_ai_admissions, got: ${admissionDetails}`);
  assert.doesNotMatch(admissionDetails, /\bSCAN\b/, `Expected no table SCAN on finals_ai_admissions, got: ${admissionDetails}`);
  const activePlan = await database.prepare("EXPLAIN QUERY PLAN DELETE FROM finals_ai_active WHERE expires_at<=?").bind(1).all();
  const activeDetails = activePlan.results.map((row) => String(row.detail ?? "")).join(" | ");
  assert.match(activeDetails, /\bSEARCH\b.*finals_ai_active_expires/, `Expected index SEARCH on finals_ai_active, got: ${activeDetails}`);
  assert.doesNotMatch(activeDetails, /\bSCAN\b/, `Expected no table SCAN on finals_ai_active, got: ${activeDetails}`);
  const selected=await seedTeaching(await worker.getR2Bucket("BUCKET"),"pharmaceutical-care-i-health-module");
  const id = crypto.randomUUID();
  const created = await post({
    action: "create", id, title: "Admission fixture",
    settings: { total: 1, multipleChoice: 1, calculations: 0, mode: "study", focus: { kind: "objectives",ids:[selected] } },
  });
  assert.equal(created.response.status, 201, created.text);
  const proposal = await post({ action: "advance", id, revision: created.body.revision });
  assert.equal(proposal.response.status, 200, proposal.text);
  assert.equal(providerCalls, 1);
  const admitted = await database.prepare("SELECT COUNT(*) AS total FROM finals_ai_admissions").first();
  assert.ok(admitted.total >= 1, "an allowed provider call must persist its admission window");
  const userScope = await database.prepare(`SELECT scope_key,window_start,expires_at FROM finals_ai_admissions
    WHERE scope_key LIKE 'user:%' LIMIT 1`).first();
  assert.ok(userScope, "the admitted provider call must include a per-user scope");
  await database.batch(Array.from({ length: 200 }, () =>
    database.prepare(`INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at)
      VALUES (?,?,?,?)`).bind(crypto.randomUUID(), userScope.scope_key, userScope.window_start, userScope.expires_at)));
  const denied = await post({ action: "advance", id, revision: proposal.body.revision });
  assert.equal(denied.response.status, 429, denied.text);
  assert.match(denied.response.headers.get("retry-after") ?? "", /^\d+$/);
  assert.equal(providerCalls, 1, "Denied admission must happen before the provider request");
  const audit = await database.prepare("SELECT COUNT(*) AS total FROM finals_ai_calls").first();
  assert.equal(audit.total, 1, "Denied provider admission must not create a usage row");
  console.log("AI admission verified atomic per-user limiting, Retry-After, and zero provider/audit writes after denial.");
} finally {
  await worker.dispose();
}
