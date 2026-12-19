import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";

const server = resolve("dist/server");
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const pk = JSON.parse(
  await readFile(
    new URL("../data/pharmacokinetics.json", import.meta.url),
    "utf8",
  ),
);
// Shared corrections apply to the active final drill pool (mock versions).
const [shared, noChange, conflict, rejectedQuestion, staleQuestion] =
  pk.exams.V6.filter((q) => q.options.length === 4);
let calls = 0;
let mock = "fix";
let expected = "A";
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: resolve(server, file),
  })),
  modulesRoot: server,
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "question-reports" },
  r2Buckets: ["BUCKET"],
  bindings: {
    GUIDED_LEARNING_OWNER_ID: "owner",
    FINALS_PRIVATE_CHAT: "false",
    STUDY_AI_API_KEY: "test",
    FINALS_QUESTION_REPORT_AUTO: "true",
  },
  async outboundService(request) {
    assert.equal(request.url, "https://litellm.lib.ou.edu/v1/chat/completions");
    const { messages } = await request.json();
    const item = JSON.parse(messages[1].content);
    assert.ok(!Object.hasOwn(item, "response") && !Object.hasOwn(item, "user"));
    calls++;
    if (mock === "failure")
      return Response.json({ error: { code: "rate_limit" } }, { status: 429 });
    const passage = item.coursePassages.find(({ text }) => text.length >= 48);
    assert.ok(passage);
    const choice =
      mock === "conflict" && calls % 2 === 0
        ? expected === "A"
          ? "B"
          : "A"
        : expected;
    const quote =
      mock === "invented"
        ? "A made up quotation with no support."
        : passage.text.slice(0, 100).trim();
    const content = JSON.stringify({
      verdict: "supported",
      choice,
      rationale: "The verified course passage supports the selected option.",
      existingRationaleSupported: true,
      citations: [{ id: passage.id, quote }],
    });
    return Response.json({
      choices: [{ message: { content }, finish_reason: "stop" }],
    });
  },
});
const api = "/api/finals/pharmacokinetics";
const admin = "/api/finals-admin";
function http(user, path, body, extraHeaders = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(body === undefined
      ? {}
      : { Origin: "http://localhost", "Sec-Fetch-Site": "same-origin" }),
  };
  if (user) {
    headers["oai-authenticated-user-id"] = user;
    headers["oai-authenticated-user-email"] = user + "@sites.test";
  }
  for (const [name, value] of Object.entries(extraHeaders)) {
    if (value === null) delete headers[name];
    else headers[name] = value;
  }
  return worker.dispatchFetch("http://localhost" + path, {
    method: body === undefined ? "GET" : "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
    headers,
  });
}
async function call(user, path, body, status = 200, extraHeaders = {}) {
  const res = await http(user, path, body, extraHeaders);
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
}

try {
  const db = await worker.getD1Database("DB");
  for (const file of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_")
    .sort()) {
    const sql = await readFile(
      new URL("../drizzle/" + file, import.meta.url),
      "utf8",
    );
    await db.batch(
      sql
        .split("--> statement-breakpoint")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => db.prepare(part)),
    );
  }
  async function seed(user, question, answer = question.answer) {
    const id = crypto.randomUUID();
    const state = {
      questionIds: [question.id],
      answers: { [question.id]: answer },
      flags: [],
      checked: [],
      cursor: 0,
      requiredFields: { [question.id]: [] },
      snapshot: [question],
    };
    await db
      .prepare(
        `INSERT INTO finals_attempts
      (id,user_id,course,title,mode,created_at,updated_at,submitted_at,score,state)
      VALUES (?,?,'pharmacokinetics','Fixture','exam',1,2,2,?,?)`,
      )
      .bind(id, user, Number(answer === question.answer), JSON.stringify(state))
      .run();
    return id;
  }
  const report = (attemptId, qid) => ({
    action: "report-question",
    attemptId,
    qid,
    category: "answer_key",
  });
  const result = (user, id) => call(user, api + "?view=attempt&id=" + id);
  const learner = "learner";
  const other = "other";
  expected = shared.answer === "A" ? "B" : "A";
  const attempt = await seed(learner, shared, expected);
  const duplicateAttempt = await seed(other, shared, expected);
  const rejectedCsrf = [
    { Origin: "https://evil.example" },
    { "Sec-Fetch-Site": "same-site" },
    { "Sec-Fetch-Site": "cross-site" },
    { Origin: null, "Sec-Fetch-Site": null },
  ];
  for (const headers of rejectedCsrf) {
    await call(learner, api, report(attempt, shared.id), 403, headers);
  }
  await call(other, api, report(attempt, shared.id), 404);
  const [fixed, duplicate] = await Promise.all([
    call(learner, api, report(attempt, shared.id)),
    call(other, api, report(duplicateAttempt, shared.id)),
  ]);
  assert.equal(fixed.id, duplicate.id);
  assert.equal(calls, 2);
  const confirmed = await call(
    learner,
    api +
      "?view=question-report&id=" +
      fixed.id +
      "&attemptId=" +
      attempt +
      "&qid=" +
      shared.id,
  );
  assert.equal(confirmed.status, "needs_owner");
  assert.equal((await result(learner, attempt)).score, 0);
  assert.equal((await result(other, duplicateAttempt)).score, 0);
  assert.equal((await http("owner", "/chat")).status, 404);
  assert.equal((await http("owner", "/api/chat/models")).status, 404);
  assert.equal((await http("owner", "/settings/question-reports")).status, 200);
  assert.equal((await http(learner, "/settings/question-reports")).status, 404);
  assert.equal((await http(null, "/settings/question-reports")).status, 404);
  assert.match(await (await http("owner", "/")).text(), /Question maintenance/);
  assert.doesNotMatch(
    await (await http(learner, "/")).text(),
    /Question maintenance/,
  );
  assert.doesNotMatch(
    await (await http(null, "/")).text(),
    /Question maintenance/,
  );
  await call(null, admin + "?view=question-reports", undefined, 401);
  await call(
    null,
    admin + "?view=question-report&id=" + fixed.id,
    undefined,
    401,
  );
  await call(learner, admin + "?view=question-reports", undefined, 403);
  await call(
    learner,
    admin + "?view=question-report&id=" + fixed.id,
    undefined,
    403,
  );
  for (const action of [
    "question-report-probe",
    "approve-question-report",
    "reject-question-report",
    "retry-question-report",
    "rollback-question-report",
  ]) {
    const suffix = action === "question-report-probe" ? "" : "&id=" + fixed.id;
    await call(null, admin + "?action=" + action + suffix, {}, 401);
    await call(learner, admin + "?action=" + action + suffix, {}, 403);
    for (const headers of rejectedCsrf) {
      await call(
        "owner",
        admin + "?action=" + action + suffix,
        {},
        403,
        headers,
      );
    }
  }
  for (const headers of rejectedCsrf) {
    await call("owner", admin + "?action=regrade-php-q11", {}, 403, headers);
  }
  const detail = await call(
    "owner",
    admin + "?view=question-report&id=" + fixed.id,
  );
  assert.equal(detail.proposal.prior.answer, shared.answer);
  assert.equal(detail.proposal.revision.answer, expected);
  assert.ok(detail.proposal.proofs.length > 0);
  assert.ok(
    detail.proposal.proofs.every(
      ({ source, quote }) => source && quote.length >= 24,
    ),
  );
  assert.equal(
    (
      await call(
        "owner",
        admin + "?action=approve-question-report&id=" + fixed.id,
        {},
      )
    ).status,
    "corrected",
  );
  assert.equal((await result(learner, attempt)).score, 1);
  assert.equal((await result(other, duplicateAttempt)).score, 1);
  await call(
    "owner",
    admin + "?action=approve-question-report&id=" + fixed.id,
    {},
    409,
  );
  assert.equal(
    (
      await call(
        "owner",
        admin + "?action=rollback-question-report&id=" + fixed.id,
        {},
      )
    ).status,
    "rolled_back",
  );
  assert.equal((await result(learner, attempt)).score, 0);
  assert.equal((await result(other, duplicateAttempt)).score, 0);
  await call(
    "owner",
    admin + "?action=rollback-question-report&id=" + fixed.id,
    {},
    409,
  );

  expected = rejectedQuestion.answer === "A" ? "B" : "A";
  const rejectedAttempt = await seed(learner, rejectedQuestion, expected);
  const rejected = await call(
    learner,
    api,
    report(rejectedAttempt, rejectedQuestion.id),
  );
  assert.equal(rejected.status, "needs_owner");
  assert.equal(
    (
      await call(
        "owner",
        admin + "?action=reject-question-report&id=" + rejected.id,
        {},
      )
    ).status,
    "no_change",
  );
  assert.equal((await result(learner, rejectedAttempt)).score, 0);
  await call(
    "owner",
    admin + "?action=approve-question-report&id=" + rejected.id,
    {},
    409,
  );

  expected = staleQuestion.answer === "A" ? "B" : "A";
  const staleAttempt = await seed(learner, staleQuestion, expected);
  const stale = await call(
    learner,
    api,
    report(staleAttempt, staleQuestion.id),
  );
  assert.equal(stale.status, "needs_owner");
  const staleRow = await db
    .prepare("SELECT based_on FROM finals_question_reports WHERE id=?")
    .bind(stale.id)
    .first();
  const prior = JSON.stringify({
    answer: staleQuestion.answer,
    rationale: staleQuestion.rationale,
    sources: staleQuestion.sources,
  });
  await db
    .prepare(
      `INSERT INTO finals_question_corrections
    (id,course,subject,question_id,previous_revision,report_id,prior,revision,proofs,created_at)
    VALUES (?,'pharmacokinetics','',?,?,NULL,?,?, '[]',?)`,
    )
    .bind(
      crypto.randomUUID(),
      staleQuestion.id,
      staleRow.based_on,
      prior,
      prior,
      Date.now(),
    )
    .run();
  await call(
    "owner",
    admin + "?action=approve-question-report&id=" + stale.id,
    {},
    409,
  );
  assert.equal((await result(learner, staleAttempt)).score, 0);

  expected = noChange.answer;
  const second = await seed(learner, noChange);
  assert.equal(
    (await call(learner, api, report(second, noChange.id))).status,
    "no_change",
  );
  mock = "conflict";
  const third = await seed(learner, conflict);
  assert.equal(
    (await call(learner, api, report(third, conflict.id))).status,
    "needs_owner",
  );
  assert.equal(
    (await result(learner, third)).feedback[conflict.id].answer,
    conflict.answer,
  );

  const privateQuestion = { ...shared, id: "custom-" + crypto.randomUUID() };
  const privateAttempt = await seed(other, privateQuestion);
  const unrelated = await seed("unrelated", privateQuestion);
  expected = privateQuestion.answer === "A" ? "B" : "A";
  mock = "fix";
  assert.equal(
    (await call(other, api, report(privateAttempt, privateQuestion.id))).status,
    "corrected",
  );
  assert.equal((await result(other, privateAttempt)).score, 0);
  assert.equal((await result("unrelated", unrelated)).score, 1);
  for (const mode of ["invented", "failure"]) {
    mock = mode;
    const item = { ...shared, id: "custom-" + crypto.randomUUID() };
    const sample = await seed("new-" + mode, item);
    assert.equal(
      (await call("new-" + mode, api, report(sample, item.id))).status,
      "needs_owner",
    );
    assert.equal((await result("new-" + mode, sample)).score, 1);
  }
  console.log(
    "Question report approval, owner access, stale revisions, rejection, rollback, provider failure, and learner isolation passed.",
  );
} finally {
  await worker.dispose();
}
