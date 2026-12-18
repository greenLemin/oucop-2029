import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";

const server = resolve("dist/server");
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const pk = JSON.parse(await readFile(new URL("../data/pharmacokinetics.json", import.meta.url), "utf8"));
const pkDocs = pk.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages }));
const pkManifest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
  JSON.stringify([...pk.documents].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, sha256, pages }) => [id, sha256, pages]))
))), (b) => b.toString(16).padStart(2, "0")).join("");
const pkPageMap = new Map(pk.pages.map((p) => [`${p.documentId}:${p.page}`, p.text]));
const pkCorpusPages = pk.documents.flatMap((doc) => Array.from({ length: doc.pages }, (_, i) => ({
  documentId: doc.id,
  page: i + 1,
  purpose: ["exam", "exam-key", "assignment-key", "scope-guide"].includes(doc.kind) ? doc.kind : "teaching",
  text: pkPageMap.get(`${doc.id}:${i + 1}`) ?? "",
})));
// Shared corrections apply to the active final drill pool (mock versions).
const [shared, noChange, conflict, rejectedQuestion, staleQuestion] = pk.exams.V6.filter((q) => q.options.length === 4);
let calls = 0;
let mock = "fix";
let expected = "A";
let d1;
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: resolve(server, file) })),
  modulesRoot: server, compatibilityDate: "2026-05-15", compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "question-reports" }, r2Buckets: ["BUCKET", "COURSE_PDFS"], bindings: {
    SUPABASE_URL: "https://supabase.test", SUPABASE_SECRET_KEY: "test-secret",
    OU_LITELLM_BASE_URL: "https://litellm.lib.ou.edu/v1",
    FINALS_PRIVATE_CHAT: "true", OU_LITELLM_API_KEY: "test", FINALS_QUESTION_REPORT_AUTO: "true",
  },
  async outboundService(request) {
    if (request.url === "https://supabase.test/auth/v1/user") {
      const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (!token) return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json({
        id: token,
        email: token + "@sites.test",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: { oucop_admin: token === "owner" },
      });
    }
    if (request.url === "https://supabase.test/rest/v1/rpc/study_batch") {
      const { statements } = await request.json();
      const out = [];
      for (const { query, args } of statements) {
        const bound = [];
        const sqliteSql = query
          .replace(/\(\$1->>?(\d+)\)(?:::bigint)?/g, (_, idx) => {
            bound.push(args[Number(idx)]);
            return "?";
          })
          .replace(/jsonb_array_elements_text\(\?::jsonb\)/g, "json_each(?)");
        try {
          const stmt = bound.length ? d1.prepare(sqliteSql).bind(...bound) : d1.prepare(sqliteSql);
          const res = await stmt.all();
          out.push({ results: res.results ?? [], meta: { changes: res.meta?.changes ?? 0 }, success: true });
        } catch (err) {
          console.error("mock study_batch error:", err.message, sqliteSql);
          return Response.json({ message: err.message, code: "SQLITE" }, { status: 400 });
        }
      }
      return Response.json(out);
    }
    if (request.url.startsWith("https://supabase.test/rest/v1/")) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/rest/v1/courses") return Response.json({ manifest: pkManifest, revision: "rev-1" });
      if (pathname === "/rest/v1/documents") return Response.json(pkDocs);
      if (pathname === "/rest/v1/pages") {
        const offset = Number(searchParams.get("offset") ?? 0);
        const limit = Number(searchParams.get("limit") ?? pkCorpusPages.length);
        return Response.json(pkCorpusPages.slice(offset, offset + limit));
      }
      if ((request.headers.get("accept") ?? "").includes("vnd.pgrst.object+json")) {
        return Response.json({ code: "PGRST116", details: "The result contains 0 rows", message: "JSON object requested, multiple (or no) rows returned" }, { status: 406 });
      }
      return Response.json([]);
    }
    if (request.url === "https://litellm.lib.ou.edu/v1/embeddings") return Response.json({ error: { code: "unavailable" } }, { status: 503 });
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
    headers: { "Content-Type": "application/json", cookie: "oucop_access=" + user },
  });
}
async function call(user, path, body, status = 200) {
  const res = await http(user, path, body);
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
}

try {
  const db = await worker.getD1Database("DB");
  d1 = db;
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
  const rejectedDecision = await call("owner", admin + "?action=reject-question-report&id=" + rejected.id, {});
  assert.equal(rejectedDecision.status, "no_change");
  assert.equal(rejectedDecision.detail, "The owner rejected the proposed correction.");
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
  const conflictReport = await call(learner, api, report(third, conflict.id));
  assert.equal(conflictReport.status, "needs_owner");
  assert.equal((await result(learner, third)).feedback[conflict.id].answer, conflict.answer);
  await call("owner", admin + "?action=approve-question-report&id=" + conflictReport.id, {}, 409);
  const dismissedConflict = await call("owner", admin + "?action=reject-question-report&id=" + conflictReport.id, {});
  assert.equal(dismissedConflict.status, "no_change");
  assert.equal(dismissedConflict.detail, "The owner dismissed the report with no change.");
  await call("owner", admin + "?action=reject-question-report&id=" + conflictReport.id, {}, 409);
  assert.equal(await db.prepare("SELECT id FROM finals_question_corrections WHERE report_id=?").bind(conflictReport.id).first(), null);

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
    const pending = await call("new-" + mode, api, report(sample, item.id));
    assert.equal(pending.status, "needs_owner");
    assert.equal((await result("new-" + mode, sample)).score, 1);
    await call("owner", admin + "?action=approve-question-report&id=" + pending.id, {}, 409);
    const dismissed = await call("owner", admin + "?action=reject-question-report&id=" + pending.id, {});
    assert.equal(dismissed.status, "no_change");
    assert.equal(dismissed.detail, "The owner dismissed the report with no change.");
    assert.equal(await db.prepare("SELECT id FROM finals_question_corrections WHERE report_id=?").bind(pending.id).first(), null);
  }

  // Verify written/calculation inspection keys and guest AI report flags + guards.
  const writtenId = crypto.randomUUID();
  const writtenQuestion = {
    id: "written-" + crypto.randomUUID(),
    number: 1,
    stem: "Calculate the clearance from dose and AUC.",
    options: [],
    fields: [{ id: "cl", label: "Clearance", unit: "L/h", expected: "12.5" }],
    answerText: "CL = Dose / AUC = 12.5 L/h",
    rationale: "Divide dose by AUC.",
    objectiveIds: shared.objectiveIds,
    sources: shared.sources,
  };
  await db.prepare(`INSERT INTO finals_question_reports
    (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,lease,lease_until,detail,created_at,updated_at)
    VALUES (?,'pharmacokinetics','ai:guest-artifact',?,'guest-1','guest-attempt','orig','answer_key','needs_owner',NULL,0,'Guest report',?,?)`)
    .bind(writtenId, writtenQuestion.id, Date.now(), Date.now()).run();
  await db.prepare(`INSERT INTO finals_report_snapshots (report_id,item) VALUES (?,?)`)
    .bind(writtenId, JSON.stringify({
      question: { id: writtenQuestion.id, number: 1, stem: writtenQuestion.stem, options: [], fields: [{ id: "cl", label: "Clearance", unit: "L/h" }] },
      feedback: {
        id: writtenQuestion.id,
        answerText: writtenQuestion.answerText,
        response: null,
        fieldResults: [{ id: "cl", label: "Clearance", unit: "L/h", expected: "12.5", response: "", correct: false }],
        correct: false,
        rationale: writtenQuestion.rationale,
        objectiveIds: writtenQuestion.objectiveIds,
        sources: writtenQuestion.sources,
      },
    })).run();

  const queue = await call("owner", admin + "?view=question-reports");
  const guestRow = queue.reports.find((r) => r.id === writtenId);
  assert.ok(guestRow);
  assert.equal(guestRow.guest_ai, 1);
  assert.equal(guestRow.has_proposal, 0);
  assert.equal(Object.hasOwn(guestRow, "subject"), false);

  const guestDetail = await call("owner", admin + "?view=question-report&id=" + writtenId);
  assert.equal(guestDetail.canApprove, false);
  assert.equal(guestDetail.answerText, writtenQuestion.answerText);
  assert.equal(guestDetail.fieldResults.length, 1);
  assert.equal(guestDetail.fieldResults[0].label, "Clearance");
  assert.equal(guestDetail.fieldResults[0].expected, "12.5");
  assert.equal(guestDetail.fieldResults[0].unit, "L/h");

  assert.equal(detail.canApprove, true);
  await call("owner", admin + "?action=approve-question-report&id=" + writtenId, {}, 409);
  const dismissedGuest = await call("owner", admin + "?action=reject-question-report&id=" + writtenId, {});
  assert.equal(dismissedGuest.status, "no_change");
  assert.equal(dismissedGuest.detail, "The owner dismissed the report with no change.");
  assert.equal(await db.prepare("SELECT id FROM finals_question_corrections WHERE report_id=?").bind(writtenId).first(), null);

  // Verify guest AI report with a proposal row still blocks approval (409) and allows rejection (200 no_change).
  const guestProposalId = crypto.randomUUID();
  await db.prepare(`INSERT INTO finals_question_reports
    (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,lease,lease_until,detail,created_at,updated_at)
    VALUES (?,'pharmacokinetics','ai:guest-artifact-2',?,'guest-2','guest-attempt-2','orig','answer_key','needs_owner',NULL,0,'Private guest question: suggestion available for inspection only.',?,?)`)
    .bind(guestProposalId, "guest-q-" + crypto.randomUUID(), Date.now(), Date.now()).run();
  await db.prepare(`INSERT INTO finals_report_snapshots (report_id,item) VALUES (?,?)`)
    .bind(guestProposalId, JSON.stringify({
      question: { id: shared.id, number: 1, stem: shared.stem, options: shared.options },
      feedback: { id: shared.id, answer: shared.answer, response: null, correct: false, rationale: shared.rationale, objectiveIds: shared.objectiveIds, sources: shared.sources },
    })).run();
  await db.prepare(`INSERT INTO finals_report_proposals (report_id,proposal,created_at) VALUES (?,?,?)`)
    .bind(guestProposalId, JSON.stringify({
      prior: { answer: shared.answer, rationale: shared.rationale, sources: shared.sources },
      revision: { answer: shared.answer === "A" ? "B" : "A", rationale: "Suggested update.", sources: shared.sources },
      proofs: [],
      basedOn: "orig",
    }), Date.now()).run();
  const queue2 = await call("owner", admin + "?view=question-reports");
  const guestProposalRow = queue2.reports.find((r) => r.id === guestProposalId);
  assert.ok(guestProposalRow);
  assert.equal(guestProposalRow.guest_ai, 1);
  assert.equal(guestProposalRow.has_proposal, 1);
  const guestProposalDetail = await call("owner", admin + "?view=question-report&id=" + guestProposalId);
  assert.equal(guestProposalDetail.canApprove, false);
  await call("owner", admin + "?action=approve-question-report&id=" + guestProposalId, {}, 409);
  assert.equal(await db.prepare("SELECT id FROM finals_question_corrections WHERE report_id=?").bind(guestProposalId).first(), null);
  const rejectedGuestProposal = await call("owner", admin + "?action=reject-question-report&id=" + guestProposalId, {});
  assert.equal(rejectedGuestProposal.status, "no_change");
  assert.equal(rejectedGuestProposal.detail, "The owner rejected the proposed correction.");

  console.log("Question report approval, owner access, stale revisions, rejection, proposal-less dismissal, written inspection keys, guest AI guards, rollback, provider failure, and learner isolation passed.");
} finally {
  await worker.dispose();
}
