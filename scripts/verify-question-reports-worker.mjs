import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";

const server = resolve("dist/server");
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const pk = JSON.parse(await readFile(new URL("../data/pharmacokinetics.json", import.meta.url), "utf8"));
const pkDocs = pk.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })).sort((a, b) => a.id.localeCompare(b.id));
const pkManifest = createHash("sha256").update(JSON.stringify(pkDocs.map(({ id, sha256, pages }) => [id, sha256, pages]))).digest("hex");
const pkPageMap = new Map(pk.pages.map((p) => [p.documentId + ":" + p.page, p]));
const pkPages = pkDocs.flatMap((doc) =>
  Array.from({ length: doc.pages }, (_, i) => {
    const page = i + 1;
    const found = pkPageMap.get(doc.id + ":" + page);
    return { documentId: doc.id, page, purpose: found?.purpose ?? "teaching", text: found?.text ?? "" };
  }),
);
// Shared corrections apply to the active final drill pool (mock versions).
const pkV6FourOption = pk.exams.V6.filter((q) => q.options.length === 4);
const [shared, noChange, conflict, rejectedQuestion, staleQuestion] = pkV6FourOption;
const [guestPromoted, quotaGuestQuestion, reviewedGuestQuestion] = [pkV6FourOption[8], pkV6FourOption[10], pkV6FourOption[11]];
let calls = 0;
let mock = "fix";
let expected = "A";
let db;
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: resolve(server, file) })),
  modulesRoot: server, compatibilityDate: "2026-05-15", compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "question-reports" }, r2Buckets: ["COURSE_PDFS"], bindings: {
    GUIDED_LEARNING_OWNER_ID: "owner", FINALS_PRIVATE_CHAT: "true", OU_LITELLM_API_KEY: "test",
    OU_LITELLM_BASE_URL: "https://litellm.lib.ou.edu/v1",
    FINALS_QUESTION_REPORT_AUTO: "true", SUPABASE_URL: "https://supabase.test", SUPABASE_SECRET_KEY: "test-secret",
  },
  async outboundService(request) {
    if (request.url.startsWith("https://supabase.test/auth/v1/user")) {
      const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!token) return Response.json({ message: "Unauthorized" }, { status: 401 });
      return Response.json({
        id: token, email: token + "@sites.test", email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: { oucop_admin: token === "owner" },
      });
    }
    if (request.url.startsWith("https://supabase.test/rest/v1/rpc/study_batch")) {
      const { statements } = await request.json();
      const out = [];
      for (const { query, args } of statements) {
        const bound = [];
        const sql = query
          .replace(/\(\$1->>?(\d+)\)(?:::bigint)?/g, (_, idx) => {
            bound.push(args[Number(idx)]);
            return "?";
          })
          .replace(/jsonb_array_elements_text\(\?::jsonb\)/g, "json_each(?)");
        try {
          const res = await db.prepare(sql).bind(...bound).all();
          out.push({ results: res.results ?? [], meta: { changes: res.meta?.changes ?? 0 }, success: true });
        } catch (err) {
          return Response.json({ message: err.message }, { status: 500 });
        }
      }
      return Response.json(out);
    }
    if (request.url.startsWith("https://supabase.test/rest/v1/courses")) {
      const row = { manifest: pkManifest, revision: "fixture" };
      return Response.json((request.headers.get("accept") ?? "").includes("object+json") ? row : [row]);
    }
    if (request.url.startsWith("https://supabase.test/rest/v1/documents")) {
      return Response.json(pkDocs);
    }
    if (request.url.startsWith("https://supabase.test/rest/v1/pages")) {
      const url = new URL(request.url);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = url.searchParams.get("limit");
      if (limit !== null) return Response.json(pkPages.slice(offset, offset + Number(limit)));
      const range = request.headers.get("range") ?? "";
      const match = /(\d+)-(\d+)/.exec(range);
      if (match) return Response.json(pkPages.slice(Number(match[1]), Number(match[2]) + 1));
      return Response.json(pkPages);
    }
    if (request.url.startsWith("https://supabase.test/rest/v1/")) {
      return Response.json([]);
    }
    assert.equal(request.url, "https://litellm.lib.ou.edu/v1/chat/completions");
    const { messages } = await request.json();
    const item = JSON.parse(messages[1].content);
    assert.ok(!Object.hasOwn(item, "response") && !Object.hasOwn(item, "user"));
    calls++;
    if (mock === "failure") return Response.json({ error: { code: "rate_limit" } }, { status: 429 });
    const passage = item.coursePassages.find(({ text }) => text.length >= 48);
    assert.ok(passage);
    const choice = mock === "conflict" && calls % 2 === 0 ? (expected === "A" ? "B" : "A") : expected;
    const quote = mock === "invented" ? "A made up quotation with no support." : passage.text.slice(0, 100).trim();
    const content = JSON.stringify({ verdict: "supported", choice, rationale: "The verified course passage supports the selected option.",
      existingRationaleSupported: true, citations: [{ id: passage.id, quote }] });
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  },
});
const api = "/api/finals/pharmacokinetics";
const admin = "/api/finals-admin";
function http(user, path, body) {
  return worker.dispatchFetch("http://localhost" + path, {
    method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      "Content-Type": "application/json", Origin: "http://localhost",
      Cookie: "oucop_access=" + user,
    },
  });
}
async function call(user, path, body, status = 200) {
  const res = await http(user, path, body);
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
}
async function guestPost(path, body, status = 200) {
  const res = await worker.dispatchFetch("http://localhost" + path, {
    method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Origin: "http://localhost" },
  });
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
}

try {
  db = await worker.getD1Database("DB");
  for (const file of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_").sort()) {
    const sql = await readFile(new URL("../drizzle/" + file, import.meta.url), "utf8");
    await db.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean).map((part) => db.prepare(part)));
  }
  async function seed(user, question, answer = question.answer) {
    const id = crypto.randomUUID();
    const state = { questionIds: [question.id], answers: { [question.id]: answer }, flags: [], checked: [],
      cursor: 0, requiredFields: { [question.id]: [] }, snapshot: [question] };
    await db.prepare(`INSERT INTO finals_attempts
      (id,user_id,course,title,mode,created_at,updated_at,submitted_at,score,state)
      VALUES (?,?,'pharmacokinetics','Fixture','exam',1,2,2,?,?)`)
      .bind(id, user, Number(answer === question.answer), JSON.stringify(state)).run();
    return id;
  }
  const report = (attemptId, qid) => ({ action: "report-question", attemptId, qid, category: "answer_key" });
  const result = (user, id) => call(user, api + "?view=attempt&id=" + id);
  const learner = "learner";
  const other = "other";
  expected = shared.answer === "A" ? "B" : "A";
  const attempt = await seed(learner, shared, expected);
  const duplicateAttempt = await seed(other, shared, expected);
  await call(other, api, report(attempt, shared.id), 404);
  const [fixed, duplicate] = await Promise.all([
    call(learner, api, report(attempt, shared.id)), call(other, api, report(duplicateAttempt, shared.id)),
  ]);
  assert.equal(fixed.id, duplicate.id);
  assert.equal(calls, 2);
  const confirmed = await call(learner, api + "?view=question-report&id=" + fixed.id + "&attemptId=" + attempt + "&qid=" + shared.id);
  assert.equal(confirmed.status, "needs_owner");
  assert.equal((await result(learner, attempt)).score, 0);
  assert.equal((await result(other, duplicateAttempt)).score, 0);
  await call(learner, admin + "?view=question-reports", undefined, 404);
  await call(learner, admin + "?view=question-report&id=" + fixed.id, undefined, 404);
  for (const action of ["approve-question-report", "reject-question-report", "retry-question-report", "rollback-question-report"]) {
    await call(learner, admin + "?action=" + action + "&id=" + fixed.id, {}, 404);
  }
  const detail = await call("owner", admin + "?view=question-report&id=" + fixed.id);
  assert.equal(detail.proposal.prior.answer, shared.answer);
  assert.equal(detail.proposal.revision.answer, expected);
  assert.ok(detail.proposal.proofs.length > 0);
  assert.ok(detail.proposal.proofs.every(({ source, quote }) => source && quote.length >= 24));
  assert.equal((await call("owner", admin + "?action=approve-question-report&id=" + fixed.id, {})).status, "corrected");
  assert.equal((await result(learner, attempt)).score, 1);
  assert.equal((await result(other, duplicateAttempt)).score, 1);
  await call("owner", admin + "?action=approve-question-report&id=" + fixed.id, {}, 409);
  assert.equal((await call("owner", admin + "?action=rollback-question-report&id=" + fixed.id, {})).status, "rolled_back");
  assert.equal((await result(learner, attempt)).score, 0);
  assert.equal((await result(other, duplicateAttempt)).score, 0);
  await call("owner", admin + "?action=rollback-question-report&id=" + fixed.id, {}, 409);

  expected = rejectedQuestion.answer === "A" ? "B" : "A";
  const rejectedAttempt = await seed(learner, rejectedQuestion, expected);
  const rejected = await call(learner, api, report(rejectedAttempt, rejectedQuestion.id));
  assert.equal(rejected.status, "needs_owner");
  assert.equal((await call("owner", admin + "?action=reject-question-report&id=" + rejected.id, {})).status, "no_change");
  assert.equal((await result(learner, rejectedAttempt)).score, 0);
  await call("owner", admin + "?action=approve-question-report&id=" + rejected.id, {}, 409);

  expected = staleQuestion.answer === "A" ? "B" : "A";
  const staleAttempt = await seed(learner, staleQuestion, expected);
  const stale = await call(learner, api, report(staleAttempt, staleQuestion.id));
  assert.equal(stale.status, "needs_owner");
  const staleRow = await db.prepare("SELECT based_on FROM finals_question_reports WHERE id=?").bind(stale.id).first();
  const prior = JSON.stringify({ answer: staleQuestion.answer, rationale: staleQuestion.rationale, sources: staleQuestion.sources });
  await db.prepare(`INSERT INTO finals_question_corrections
    (id,course,subject,question_id,previous_revision,report_id,prior,revision,proofs,created_at)
    VALUES (?,'pharmacokinetics','',?,?,NULL,?,?, '[]',?)`)
    .bind(crypto.randomUUID(), staleQuestion.id, staleRow.based_on, prior, prior, Date.now()).run();
  await call("owner", admin + "?action=approve-question-report&id=" + stale.id, {}, 409);
  assert.equal((await result(learner, staleAttempt)).score, 0);

  expected = noChange.answer;
  const second = await seed(learner, noChange);
  assert.equal((await call(learner, api, report(second, noChange.id))).status, "no_change");
  mock = "conflict";
  const third = await seed(learner, conflict);
  assert.equal((await call(learner, api, report(third, conflict.id))).status, "needs_owner");
  assert.equal((await result(learner, third)).feedback[conflict.id].answer, conflict.answer);

  const privateQuestion = { ...shared, id: "custom-" + crypto.randomUUID() };
  const privateAttempt = await seed(other, privateQuestion);
  const unrelated = await seed("unrelated", privateQuestion);
  expected = privateQuestion.answer === "A" ? "B" : "A";
  mock = "fix";
  assert.equal((await call(other, api, report(privateAttempt, privateQuestion.id))).status, "corrected");
  assert.equal((await result(other, privateAttempt)).score, 0);
  assert.equal((await result("unrelated", unrelated)).score, 1);
  for (const mode of ["invented", "failure"]) {
    mock = mode;
    const item = { ...shared, id: "custom-" + crypto.randomUUID() };
    const sample = await seed("new-" + mode, item);
    assert.equal((await call("new-" + mode, api, report(sample, item.id))).status, "needs_owner");
    assert.equal((await result("new-" + mode, sample)).score, 1);
  }

  // Signed-in promotion of an unreviewed guest shared report.
  mock = "fix";
  expected = guestPromoted.answer === "A" ? "B" : "A";
  const callsBeforeGuest = calls;
  const guestShared = await guestPost(api + "/guest-ai", {
    action: "report-question", category: "citation", attemptId: crypto.randomUUID(),
    source: { kind: "premade", version: "V6", qid: guestPromoted.id },
  });
  assert.equal(guestShared.status, "needs_owner");
  assert.equal(calls, callsBeforeGuest, "initial guest shared report does not run AI review");
  const initialGuestRow = await db.prepare("SELECT subject,reporter_id,status FROM finals_question_reports WHERE id=?")
    .bind(guestShared.id).first();
  assert.equal(initialGuestRow.subject, "");
  assert.equal(initialGuestRow.status, "needs_owner");
  assert.ok(initialGuestRow.reporter_id.startsWith("p2guest:"));

  const promoterAttempt = await seed("promoter", guestPromoted, expected);
  const promoted = await call("promoter", api, report(promoterAttempt, guestPromoted.id));
  assert.equal(promoted.id, guestShared.id, "signed-in report promotes the existing guest shared row");
  assert.equal(promoted.status, "needs_owner");
  assert.equal(calls, callsBeforeGuest + 2, "promoting an unreviewed guest report triggers AI verification");
  const promotedRow = await db.prepare("SELECT subject,reporter_id,attempt_id,category FROM finals_question_reports WHERE id=?")
    .bind(promoted.id).first();
  assert.deepEqual(promotedRow, { subject: "", reporter_id: "promoter", attempt_id: promoterAttempt, category: "answer_key" });
  const promotedCount = await db.prepare("SELECT COUNT(*) AS total FROM finals_question_reports WHERE course='pharmacokinetics' AND subject='' AND question_id=?")
    .bind(guestPromoted.id).first();
  assert.equal(promotedCount.total, 1, "promotion creates zero duplicate queue entries");
  const promoterAiCalls = await db.prepare("SELECT COUNT(*) AS total FROM finals_ai_calls WHERE user_id='promoter' AND pool='question-report'").first();
  assert.equal(promoterAiCalls.total, 2, "promoted AI verification calls are attributed to the signed-in learner");

  const secondPromoterAttempt = await seed("second-promoter", guestPromoted, expected);
  const dedupedAfterPromotion = await call("second-promoter", api, report(secondPromoterAttempt, guestPromoted.id));
  assert.equal(dedupedAfterPromotion.id, promoted.id);
  assert.equal(calls, callsBeforeGuest + 2, "second signed-in report after promotion does not re-run AI review");
  assert.equal((await call("owner", admin + "?action=approve-question-report&id=" + promoted.id, {})).status, "corrected");
  assert.equal((await result("promoter", promoterAttempt)).score, 1);

  // Signed-in user at the 12-report 24-hour quota receives HTTP 429 instead of promoting a guest row.
  const quotaGuest = await guestPost(api + "/guest-ai", {
    action: "report-question", category: "rationale", attemptId: crypto.randomUUID(),
    source: { kind: "premade", version: "V6", qid: quotaGuestQuestion.id },
  });
  const quotaNow = Date.now();
  for (let i = 0; i < 12; i++) {
    await db.prepare(`INSERT INTO finals_question_reports
      (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,created_at,updated_at)
      VALUES (?,'pharmacokinetics','quota-learner',?,'quota-learner',?,'orig','answer_key','no_change',?,?)`)
      .bind(crypto.randomUUID(), "quota-q-" + i, crypto.randomUUID(), quotaNow, quotaNow).run();
  }
  const quotaAttempt = await seed("quota-learner", quotaGuestQuestion);
  const callsBeforeQuota = calls;
  await call("quota-learner", api, report(quotaAttempt, quotaGuestQuestion.id), 429);
  assert.equal(calls, callsBeforeQuota, "quota-exhausted learner cannot trigger AI review via guest promotion");
  const untouchedGuest = await db.prepare("SELECT reporter_id,status FROM finals_question_reports WHERE id=?")
    .bind(quotaGuest.id).first();
  assert.ok(untouchedGuest.reporter_id.startsWith("p2guest:"));
  assert.equal(untouchedGuest.status, "needs_owner");

  // Guest report that already has a proposal (e.g. via owner retry) is not re-run on signed-in report.
  expected = reviewedGuestQuestion.answer === "A" ? "B" : "A";
  const reviewedGuest = await guestPost(api + "/guest-ai", {
    action: "report-question", category: "answer_key", attemptId: crypto.randomUUID(),
    source: { kind: "premade", version: "V6", qid: reviewedGuestQuestion.id },
  });
  const callsBeforeOwnerRetry = calls;
  assert.equal((await call("owner", admin + "?action=retry-question-report&id=" + reviewedGuest.id, {})).status, "needs_owner");
  assert.equal(calls, callsBeforeOwnerRetry + 2);
  const afterRetryAttempt = await seed("after-retry", reviewedGuestQuestion, expected);
  const afterRetryReport = await call("after-retry", api, report(afterRetryAttempt, reviewedGuestQuestion.id));
  assert.equal(afterRetryReport.id, reviewedGuest.id);
  assert.equal(calls, callsBeforeOwnerRetry + 2, "signed-in report does not re-run AI review when a guest report already has a proposal");
  const stillGuest = await db.prepare("SELECT reporter_id FROM finals_question_reports WHERE id=?").bind(reviewedGuest.id).first();
  assert.ok(stillGuest.reporter_id.startsWith("p2guest:"));

  console.log("Question report approval, guest promotion, quota enforcement, owner access, stale revisions, rejection, rollback, provider failure, and learner isolation passed.");
} finally {
  await worker.dispose();
}
