import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Miniflare } from "miniflare";

const worker = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('ok'); } }",
  compatibilityDate: "2026-05-15",
  d1Databases: { DB: "ai-migration-fixture" },
});

const apply = async (database, names) => {
  for (const name of names) {
    const sql = await readFile(new URL("../drizzle/" + name, import.meta.url), "utf8");
    await database.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean).map((part) => database.prepare(part)));
  }
};

try {
  const database = await worker.getD1Database("DB");
  const migrations = (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_").sort();
  const v95 = migrations.filter((name) => name < "0008_");
  const added = migrations.filter((name) => name >= "0008_");
  await apply(database, v95);
  await database.prepare(`INSERT INTO finals_custom_exams
    (id,user_id,course,title,status,state,updated_at,revision,lease,lease_until)
    VALUES ('v95-exam','v95-user','pharmacokinetics','V95 exam','building','{}',1,3,NULL,0)`).run();
  await database.prepare(`INSERT INTO finals_ai_calls(id,user_id,day,pool)
    VALUES ('v95-call','v95-user','2026-12-08','builder')`).run();
  await apply(database, added);
  const exam = await database.prepare("SELECT title,status,revision FROM finals_custom_exams WHERE id='v95-exam'").first();
  const call = await database.prepare("SELECT pool FROM finals_ai_calls WHERE id='v95-call'").first();
  assert.deepEqual({ ...exam }, { title: "V95 exam", status: "building", revision: 3 });
  assert.equal(call.pool, "builder");
  const tables = await database.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('finals_ai_active','finals_ai_admissions','finals_builder_canaries','finals_guest_steps')`).all();
  assert.equal(tables.results.length, 4);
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
  console.log("AI migrations preserved populated v95 exams and usage rows while adding v97 coordination tables and expires_at indexes.");
} finally {
  await worker.dispose();
}
