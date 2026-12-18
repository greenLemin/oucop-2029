import {seedTeaching,solution} from "./fixture-course.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const course = "public-health-policy";
const signingSecret = "guest-ai-worker-test-signing-secret";
const proof = "The blue classroom card is the marked reference.";
let modelCalls = 0;
let bundledQuote, hybridObjective;
let knowledgeVerificationMode = "correct";
const thinkingOptions = [];
const proposalCallsByObjective = new Map();
let emptyAfterProposalCount = Number.POSITIVE_INFINITY;

const supabaseOrigin = "http://supabase.test";
let db;
let bucket;
async function readFixtureCorpus(courseId) {
  if (!bucket || !courseId) return null;
  const obj = await bucket.get(`finals-index/${courseId}/corpus.json`);
  if (!obj) return null;
  const data = JSON.parse(await obj.text());
  return { metadata: obj.customMetadata ?? {}, data };
}
async function handleSupabase(request) {
  const url = new URL(request.url);
  if (url.pathname === "/auth/v1/user") {
    const token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "").trim();
    if (!token) return Response.json({ message: "Unauthorized" }, { status: 401 });
    return Response.json({ id: token, email: `${token}@sites.test`, email_confirmed_at: "2026-01-01T00:00:00Z", app_metadata: {} });
  }
  if (url.pathname === "/rest/v1/courses") {
    const courseId = url.searchParams.get("id")?.replace(/^eq\./, "");
    const fixture = await readFixtureCorpus(courseId);
    const wantsObject = (request.headers.get("Accept") ?? "").includes("application/vnd.pgrst.object+json");
    if (!fixture) return wantsObject
      ? Response.json({ code: "PGRST116", details: "The result contains 0 rows", message: "JSON object requested, multiple (or no) rows returned" }, { status: 406 })
      : Response.json([]);
    const row = { manifest: fixture.metadata.manifest ?? "", revision: fixture.metadata.revision ?? "" };
    return Response.json(wantsObject ? row : [row]);
  }
  if (url.pathname === "/rest/v1/documents") {
    const courseId = url.searchParams.get("course")?.replace(/^eq\./, "");
    const fixture = await readFixtureCorpus(courseId);
    return Response.json(fixture ? fixture.data.documents : []);
  }
  if (url.pathname === "/rest/v1/pages") {
    const courseId = url.searchParams.get("course")?.replace(/^eq\./, "");
    const fixture = await readFixtureCorpus(courseId);
    if (!fixture) return Response.json([]);
    const byKey = new Map(fixture.data.pages.map((p) => [`${p.documentId}:${p.page}`, p]));
    const allPages = [];
    for (const doc of fixture.data.documents) {
      for (let page = 1; page <= doc.pages; page++) {
        const found = byKey.get(`${doc.id}:${page}`);
        allPages.push(found ?? { documentId: doc.id, page, purpose: "noncontent", text: "" });
      }
    }
    allPages.sort((a, b) => a.documentId.localeCompare(b.documentId) || a.page - b.page);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limitParam = url.searchParams.get("limit");
    const slice = limitParam !== null ? allPages.slice(offset, offset + Number(limitParam)) : allPages;
    return Response.json(slice);
  }
  if (url.pathname === "/rest/v1/rpc/study_batch") {
    const { statements } = await request.json();
    const out = [];
    for (const { query, args = [] } of statements) {
      const bound = [];
      const sql = query
        .replace(/\bGREATEST\(/gi, "MAX(")
        .replace(/\bLEAST\(/gi, "MIN(")
        .replace(/(?<!LIMIT\s+-?\d+\s+)\bOFFSET\s+(\d+)\b/gi, "LIMIT -1 OFFSET $1")
        .replace(/\(\$1->>(\d+)\)(?:::bigint)?|\(\$1->(\d+)\)/g, (_, a, b) => {
          const value = args[Number(a ?? b)];
          bound.push(Array.isArray(value) ? new Uint8Array(value) : value);
          return "?";
        })
        .replace(/jsonb_array_elements_text\(([^)]+)::jsonb\)/gi, "json_each($1)");
      const res = await db.prepare(sql).bind(...bound).all();
      out.push({ results: res.results ?? [], meta: { changes: res.meta?.changes ?? 0 }, success: true });
    }
    return Response.json(out);
  }
  return new Response("Not found", { status: 404 });
}

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "guest-ai-fixture" },
  r2Buckets: ["COURSE_PDFS"],
  bindings: {
    OU_LITELLM_API_KEY: "fixture-ou-key", OU_LITELLM_BASE_URL: "http://litellm.test", FINALS_GUEST_SIGNING_KEY: signingSecret,
    SUPABASE_URL: supabaseOrigin, SUPABASE_SECRET_KEY: "fixture-supabase-key",
    FINALS_AI_SITE_TOTAL: "113", FINALS_AI_ANON_PER_USER: "30",
    GUIDED_LEARNING_TEXT_MODEL: "fixture-model",
  },
  async outboundService(request) {
    if (request.url.startsWith(supabaseOrigin)) return handleSupabase(request);
    ++modelCalls;
    const { messages, chat_template_kwargs } = await request.json();
    thinkingOptions.push(Boolean(chat_template_kwargs));
    const input = JSON.parse(messages[1].content);
    let output;
    if (input.problems) {
      output = { stems: input.problems.map(p => "A fictional study reports the measurements below. Calculate " + p.target + " using " + p.method + ".") };
    } else if (input.task?.startsWith("Write ")) {
      const proposalNumber = (proposalCallsByObjective.get(input.objective) ?? 0) + 1;
      proposalCallsByObjective.set(input.objective, proposalNumber);
      if (!input.evidence) {
        output = { items: [{ stem: "Which statement best describes a receptor antagonist?", options: [
          "It blocks receptor activation without activating the receptor", "It activates the receptor fully", "It increases receptor number", "It irreversibly removes the receptor gene",
        ], answer: 0 }] };
      } else if (proposalNumber > emptyAfterProposalCount) {
        output = { items: [] };
      } else {
        const [citation, excerpt] = input.evidence[0];
        output = { items: [{ stem: "Which classroom card is identified in the teaching material?", options: ["Blue classroom card", "Red classroom card", "Green classroom card", "Purple classroom card"], answer: 0, citation }] };
        if (input.objective === hybridObjective) bundledQuote = excerpt.slice(0, 90).trim();
        else assert.ok(excerpt.includes(proof));
      }
    } else if (input.task?.startsWith("Independently check ")) {
      output = { items: input.items.map((item) => {
        if (knowledgeVerificationMode === "reject") return { i: item.i, decision: "reject" };
        let answer = "ABCD"[item.options.indexOf("It blocks receptor activation without activating the receptor")];
        if (knowledgeVerificationMode === "mismatch") answer = answer === "A" ? "B" : "A";
        return { i: item.i, decision: "verified", answer, confidence: knowledgeVerificationMode === "low-confidence" ? 0.7 : 0.99,
          rationale: "An antagonist blocks receptor activation without producing activation." };
      }) };
    } else if (input.task?.startsWith("Solve ")) {
      output = { items: input.items.map((item) => ({
        i: item.i,...solution(item.options), answer: "ABCDE"[item.options.indexOf("Blue classroom card")],
        quote: input.objective === hybridObjective ? bundledQuote : proof,
      })) };
    } else {
      const source = input.evidence[0];
      output = { status: "grounded", title: "Fixture answer", blocks: [{ text: "The course material identifies the card.", citations: [{ id: source.id, quote: source.text.slice(0, 80) }] }] };
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: "stop" }] });
  },
});

const origin = "http://localhost";
const guestEndpoint = (id) => `${origin}/api/finals/${id}/guest-ai`;
const authHeaders = (user) => ({ Cookie: `oucop_access=${user}` });
const headers = (cookie, extra = {}) => ({ "Content-Type": "application/json", Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...extra });
async function post(path, body, { cookie, user, originHeader = origin, status } = {}) {
  const cookies = [cookie, user ? `oucop_access=${user}` : null].filter(Boolean).join("; ");
  const response = await worker.dispatchFetch(path, {
    method: "POST", headers: { "Content-Type": "application/json", ...(originHeader ? { Origin: originHeader } : {}),
      ...(cookies ? { Cookie: cookies } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  if (Array.isArray(status)) assert.ok(status.includes(response.status), text.slice(0, 500));
  else if (status !== undefined) assert.equal(response.status, status, text.slice(0, 500));
  return { response, body: text ? JSON.parse(text) : null, text };
}
function cookieFrom(response) {
  const setCookie = response.headers.get("Set-Cookie");
  assert.match(setCookie ?? "", /HttpOnly; Secure; SameSite=Strict/);
  return setCookie.split(";")[0];
}

db = await worker.getD1Database("DB");
try {
  for (const file of (await readdir(new URL("../drizzle/", import.meta.url))).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL("../drizzle/" + file, import.meta.url), "utf8");
    for (const statement of sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)) await db.prepare(statement).run();
  }

  const courseData = JSON.parse(await readFile(new URL(`../data/${course}.json`, import.meta.url), "utf8"));
  const objective = courseData.objectives[0];
  const pinned = objective.evidencePages[0];
  const premade = courseData.exams.V1[0];
  const documents = courseData.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })).sort((a, b) => a.id.localeCompare(b.id));
  const manifest = createHash("sha256").update(JSON.stringify(documents.map(({ id, sha256, pages }) => [id, sha256, pages]))).digest("hex");
  bucket = await worker.getR2Bucket("COURSE_PDFS");
  await bucket.put(`finals-index/${course}/corpus.json`, JSON.stringify({ course, documents,
    pages: [
      { ...pinned, purpose: "teaching", text: objective.title + " " + proof },
      { ...premade.sources[0], purpose: "teaching", text: premade.rationale },
    ] }), {
    customMetadata: { revision: "guest-ai-fixture", manifest },
  });

  // Health has no bundled pages. Final-scoped Biotechnology
  // cannot fall back to general knowledge for excluded objectives.
  const hybridCourse = "pharmaceutical-care-i-health-module";
  const hybridStatus = await worker.dispatchFetch(guestEndpoint(hybridCourse), { headers: headers() });
  assert.equal(hybridStatus.status, 200);
  const hybridInfo = await hybridStatus.json();
  assert.equal(hybridInfo.available, true);
  assert.equal(hybridInfo.generationReady, true);
  assert.equal(hybridInfo.corpusReady, false);
  assert.equal(hybridInfo.generationMode, "hybrid", "An unindexed custom course remains available in hybrid mode");
  const hybridData = JSON.parse(await readFile(new URL(`../data/${hybridCourse}.json`, import.meta.url), "utf8"));
  await seedTeaching(bucket,hybridCourse);
  hybridObjective = hybridData.objectives[0].title;
  const hybridSettings = { total: 1, multipleChoice: 1, calculations: 0, mode: "study",
    focus: { kind: "objectives", ids: [hybridData.objectives[0].id] } };
  const hybridId = crypto.randomUUID();
  const hybridCreate = await post(guestEndpoint(hybridCourse), {
    action: "create", id: hybridId, title: "Hybrid fallback", settings: hybridSettings,
  }, { status: 201 });
  const hybridCookie = cookieFrom(hybridCreate.response);
  const hybridProposal = await post(guestEndpoint(hybridCourse), {
    action: "advance", continuation: hybridCreate.body.continuation,
  }, { cookie: hybridCookie, status: 200 });
  assert.equal(hybridProposal.body.build.status, "building");
  const hybridReady = await post(guestEndpoint(hybridCourse), {
    action: "advance", continuation: hybridProposal.body.continuation,
  }, { cookie: hybridCookie, status: 200 });
  assert.equal(hybridReady.body.build.status, "ready", "Grounded generation uses the indexed lecture");
  const hybridArtifact = JSON.parse(Buffer.from(hybridReady.body.artifact.split(".")[0], "base64url").toString("utf8"));
  assert.equal(hybridArtifact.questions[0].provenance, "course-evidence");
  assert.equal(hybridArtifact.questions[0].sources.length, 1);
  assert.ok(hybridArtifact.questions[0].rationale.includes(bundledQuote.normalize("NFKC")));
  assert.equal(thinkingOptions[0], true, "Guest generation must honor the configured thinking-control profile");

  proposalCallsByObjective.clear();
  emptyAfterProposalCount = 1;
  const partialSettings = { total: 5, multipleChoice: 5, calculations: 0, mode: "study",
    focus: { kind: "objectives", ids: [hybridData.objectives[0].id] } };
  const partialCreate = await post(guestEndpoint(hybridCourse), {
    action: "create", id: crypto.randomUUID(), title: "Source-limited guest exam", settings: partialSettings,
  }, { status: 201 });
  const partialCookie = cookieFrom(partialCreate.response);
  let partialContinuation = partialCreate.body.continuation;
  for (let step = 0; step < 4; step++) {
    const advanced = await post(guestEndpoint(hybridCourse), {
      action: "advance", continuation: partialContinuation,
    }, { cookie: partialCookie, status: 200 });
    partialContinuation = advanced.body.continuation;
    if (advanced.body.build.status === "paused") {
      assert.equal(advanced.body.build.pause.kind, "evidence");
      assert.equal(advanced.body.build.readyCount, 1);
      assert.match(advanced.body.build.issue, /Generated 1 of 5 questions/);
    }
  }
  const acceptedGuestPartial = await post(guestEndpoint(hybridCourse), {
    action: "shorten", continuation: partialContinuation,
  }, { cookie: partialCookie, status: 201 });
  assert.equal(acceptedGuestPartial.body.build.status, "ready");
  assert.equal(acceptedGuestPartial.body.build.readyCount, 1);
  assert.equal(acceptedGuestPartial.body.build.settings.total, 1);
  const guestPartialArtifact = JSON.parse(Buffer.from(acceptedGuestPartial.body.artifact.split(".")[0], "base64url").toString("utf8"));
  assert.equal(guestPartialArtifact.questions.length, 1);
  emptyAfterProposalCount = Number.POSITIVE_INFINITY;
  proposalCallsByObjective.clear();

  const biotech = JSON.parse(await readFile(new URL("../data/pharmaceutical-biotechnology.json", import.meta.url), "utf8"));
  await post(guestEndpoint("pharmaceutical-biotechnology"), {
    action: "create", id: crypto.randomUUID(), title: "Outside final scope",
    settings: { ...hybridSettings, focus: { kind: "objectives", ids: [biotech.finalScope.excludedObjectiveIds[0]] } },
  }, { status: 400 });

  const guestReportAttemptId = crypto.randomUUID();
  const guestReport = await post(guestEndpoint(course), {
    action: "report-question", category: "citation", attemptId: guestReportAttemptId,
    source: { kind: "premade", version: "V1", qid: premade.id },
  }, { status: 200 });
  assert.equal(guestReport.body.status, "needs_owner");
  const guestReportRow = await db.prepare("SELECT status,subject FROM finals_question_reports WHERE id=?")
    .bind(guestReport.body.id).first();
  assert.deepEqual({ status: guestReportRow.status, subject: guestReportRow.subject },
    { status: "needs_owner", subject: "" }, "guest reports enter the owner queue");
  const aiReport = await post(guestEndpoint(hybridCourse), {
    action: "report-question", category: "rationale", attemptId: guestReportAttemptId,
    source: { kind: "ai", artifact: hybridReady.body.artifact, artifactId: hybridId, qid: hybridArtifact.questions[0].id },
  }, { cookie: hybridCookie, status: 200 });
  assert.equal(aiReport.body.status, "needs_owner", "signed guest AI artifacts can be reported");

  const plan = await post(guestEndpoint(course), { action: "tutor", mode: "plan", text: "Make a short study plan",
    objectiveResults: [{ id: objective.id, correct: 1, total: 4 }] }, { status: 200 });
  assert.ok(plan.body.reply, "guest study plan uses validated local objective performance");
  const blockedPlan = await post(guestEndpoint(course), { action: "tutor", mode: "plan", text: "Make a plan",
    objectiveResults: [{ id: "not-an-objective", correct: 1, total: 2 }] }, { status: 422 });
  assert.equal(blockedPlan.response.status, 422, "guest plan rejects objective scores from a different course");
  const explanation = await post(guestEndpoint(course), { action: "tutor", mode: "explain", text: "Explain why",
    explanation: { version: "V1", qid: premade.id, mode: "exam", submitted: true, checked: false, answer: "A" } }, { status: 200 });
  assert.equal(explanation.body.reply.graded.feedback.response, "A", "guest explanation is regraded against the current catalog question");
  const ungraded = await post(guestEndpoint(course), { action: "tutor", mode: "explain", text: "Explain why",
    explanation: { version: "V1", qid: premade.id, mode: "exam", submitted: false, checked: false, answer: "A" } }, { status: 403 });
  assert.equal(ungraded.response.status, 403, "guest explanation rejects an unchecked and unsubmitted attempt");
  const mismatchedQuestion = await post(guestEndpoint(course), { action: "tutor", mode: "explain", text: "Explain why",
    explanation: { version: "V1", qid: "not-in-exam", mode: "exam", submitted: true, checked: false, answer: "A" } }, { status: 422 });
  assert.equal(mismatchedQuestion.response.status, 422, "guest explanation rejects question IDs outside the selected catalog exam");

  const chat = { id: crypto.randomUUID(), course, title: "Guest tutor history", createdAt: Date.now() - 1000, updatedAt: Date.now(), messages: [
    { id: crypto.randomUUID(), role: "student", mode: "ask", text: "What does this topic mean?" },
    { id: crypto.randomUUID(), role: "tutor", mode: "ask", text: "The classroom card is blue.", title: "Fixture answer", status: "grounded",
      blocks: [{ text: "The classroom card is blue.", citations: [{ id: "S1", quote: proof }] }],
      citations: [{ id: "S1", text: proof, source: { documentId: pinned.documentId, page: pinned.page, label: "Course source" }, quote: proof }],
      sources: [{ documentId: pinned.documentId, page: pinned.page, label: "Course source" }] },
  ] };
  const chatImportUrl = origin + "/api/guest/import";
  assert.equal((await post(chatImportUrl, { version: 1, chats: [chat] }, { status: 401 })).response.status, 401,
    "guest tutor history import requires an authenticated account");
  const chatImport = await post(chatImportUrl, { version: 1, chats: [chat] }, { user: "alice", status: 200 });
  assert.deepEqual(chatImport.body.acknowledgedChatIds, [chat.id]);
  const accountChatId = (await db.prepare("SELECT id FROM finals_chats WHERE user_id='alice' AND course=? AND title=?").bind(course, chat.title).first()).id;
  const retryChat = await post(chatImportUrl, { version: 1, chats: [chat] }, { user: "alice", status: 200 });
  assert.deepEqual(retryChat.body.acknowledgedChatIds, [chat.id], "conversation import retries acknowledge the same stored copy");
  const changedChat = { ...chat, updatedAt: Date.now() + 1, messages: [...chat.messages, { id: crypto.randomUUID(), role: "student", mode: "ask", text: "Follow-up question" }] };
  const updateChat = await post(chatImportUrl, { version: 1, chats: [changedChat] }, { user: "alice", status: 200 });
  assert.deepEqual(updateChat.body.acknowledgedChatIds, [chat.id], "a newer local conversation snapshot updates its own imported record");
  const storedChat = await db.prepare("SELECT messages FROM finals_chats WHERE id=? AND user_id='alice'").bind(accountChatId).first();
  assert.equal(JSON.parse(storedChat.messages).length, 3, "conversation updates preserve the latest complete history");
  const bobChat = await post(chatImportUrl, { version: 1, chats: [chat] }, { user: "bob", status: 200 });
  assert.deepEqual(bobChat.body.acknowledgedChatIds, [chat.id], "the same guest conversation can be imported to another account");
  const aliceIds = await db.prepare("SELECT id FROM finals_chats WHERE user_id='alice' AND course=? AND title=?").bind(course, chat.title).all();
  const bobIds = await db.prepare("SELECT id FROM finals_chats WHERE user_id='bob' AND course=? AND title=?").bind(course, chat.title).all();
  assert.notEqual(aliceIds.results[0].id, bobIds.results[0].id, "conversation IDs are isolated per account");
  const malformedChat = await post(chatImportUrl, { version: 1, chats: [{ ...chat, unexpected: true }] }, { user: "alice", status: 400 });
  assert.equal(malformedChat.response.status, 400, "conversation import rejects unknown fields");

  const badOrigin = await post(guestEndpoint(course), { action: "tutor", mode: "ask", text: "test" }, { originHeader: "https://attacker.example", status: 403 });
  assert.equal(badOrigin.response.status, 403, "cross-origin POST is denied");
  const signedIn = await post(guestEndpoint(course), { action: "tutor", mode: "ask", text: "test" }, { user: "signed-in", status: 403 });
  assert.equal(signedIn.response.status, 403, "guest API rejects signed-in accounts");

  const beforeQuota = modelCalls;
  const beforeGuestReplyRows = (await db.prepare("SELECT COUNT(*) AS total FROM finals_ai_calls").first()).total;
  const guestReplies = await Promise.all(Array.from({ length: 35 }, async () => {
    const result = await post(guestEndpoint(course), { action: "tutor", mode: "ask", text: "What is in this course material?", topic: objective.id });
    assert.equal(result.response.status, 200, result.text.slice(0, 400));
    return { ...result, cookie: cookieFrom(result.response) };
  }));
  assert.equal(guestReplies.length, 35);
  assert.equal(modelCalls - beforeQuota, 35, "all concurrent guest requests reach the provider without local caps");
  const anonymousRows = await db.prepare("SELECT COUNT(*) AS total FROM finals_ai_calls").first();
  assert.equal(anonymousRows.total, beforeGuestReplyRows + 35, "recordCall records usage without capping guest requests");

  const pkData = JSON.parse(await readFile(new URL("../data/pharmacokinetics.json", import.meta.url), "utf8"));
  const pkDocuments = pkData.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })).sort((a, b) => a.id.localeCompare(b.id));
  const pkManifest = createHash("sha256").update(JSON.stringify(pkDocuments.map(({ id, sha256, pages }) => [id, sha256, pages]))).digest("hex");
  const pkDoc = pkData.documents.find((d) => !["exam", "exam-key", "assignment-key", "scope-guide"].includes(d.kind));
  await bucket.put("finals-index/pharmacokinetics/corpus.json", JSON.stringify({
    course: "pharmacokinetics", documents: pkDocuments,
    pages: pkDoc ? [{ documentId: pkDoc.id, page: 1, purpose: "teaching", text: "Pharmacokinetics calculation reference." }] : [],
  }), { customMetadata: { manifest: pkManifest, revision: "pk-fixture" } });
  const calcStatus = await worker.dispatchFetch(guestEndpoint("pharmacokinetics"), { headers: headers() });
  assert.equal(calcStatus.status, 200);
  const calcInfo = await calcStatus.json();
  assert.ok(calcInfo.calculationObjectives.length, "the guest API advertises supported calculation objectives");
  const artifactId = crypto.randomUUID();
  const calcSettings = { total: 1, multipleChoice: 0, calculations: 1, mode: "exam", focus: { kind: "objectives", ids: [calcInfo.calculationObjectives[0]] } };
  const createdA = await post(guestEndpoint("pharmacokinetics"), { action: "create", id: artifactId, title: "Guest PK calculation", settings: calcSettings }, { status: 201 });
  const cookieA = cookieFrom(createdA.response);
  assert.equal(createdA.body.build.status, "building");
  const createdB = await post(guestEndpoint("pharmacokinetics"), { action: "create", id: crypto.randomUUID(), title: "Other session", settings: calcSettings }, { status: 201 });
  const cookieB = cookieFrom(createdB.response);
  const crossSession = await post(guestEndpoint("pharmacokinetics"), { action: "advance", continuation: createdA.body.continuation }, { cookie: cookieB, status: 403 });
  assert.equal(crossSession.response.status, 403, "continuations are bound to the session cookie");
  const draftImportUrl = origin + "/api/guest/import-draft";
  assert.equal((await post(draftImportUrl, { course: "pharmacokinetics", continuation: createdA.body.continuation }, { status: 401 })).response.status, 401,
    "guest draft import requires an account");
  const draftA = await post(draftImportUrl, { course: "pharmacokinetics", continuation: createdA.body.continuation }, { user: "alice", status: 201 });
  assert.deepEqual(draftA.body.acknowledgedIds, [artifactId]);
  assert.equal(draftA.body.exam.status, "building");
  const draftRetry = await post(draftImportUrl, { course: "pharmacokinetics", continuation: createdA.body.continuation }, { user: "alice", status: 201 });
  assert.equal(draftRetry.body.exam.id, draftA.body.exam.id, "draft import retries reuse the same account record");
  const draftB = await post(draftImportUrl, { course: "pharmacokinetics", continuation: createdA.body.continuation }, { user: "bob", status: 201 });
  assert.notEqual(draftB.body.exam.id, draftA.body.exam.id, "guest draft imports are isolated per account");
  const pausedGuest = await post(guestEndpoint("pharmacokinetics"),
    { action: "pause", continuation: createdB.body.continuation }, { cookie: cookieB, status: 200 });
  assert.equal(pausedGuest.body.build.status, "paused");
  assert.equal(pausedGuest.body.build.pause.kind, "user");
  const pausedImport = await post(draftImportUrl,
    { course: "pharmacokinetics", continuation: pausedGuest.body.continuation }, { user: "charlie", status: 201 });
  assert.equal(pausedImport.body.exam.status, "paused", "a deliberate guest pause remains paused after account import");
  const storedDraft = await db.prepare("SELECT user_id,course,status FROM finals_custom_exams WHERE id=?").bind(draftA.body.exam.id).first();
  assert.deepEqual({ user_id: storedDraft.user_id, course: storedDraft.course, status: storedDraft.status },
    { user_id: "alice", course: "pharmacokinetics", status: "building" });
  assert.equal((await post(draftImportUrl, { course: "pharmacokinetics", continuation: createdA.body.continuation },
    { user: "alice", originHeader: "https://attacker.example", status: 403 })).response.status, 403,
  "cross-origin draft import is denied");

  const [encoded, signature] = createdA.body.continuation.split(".");
  const decoded = Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  const tamperedPayload = JSON.parse(decoded);
  tamperedPayload.title += " tampered";
  const canonical = (value) => value === null || typeof value !== "object" ? JSON.stringify(value)
    : Array.isArray(value) ? "[" + value.map(canonical).join(",") + "]"
      : "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  const tampered = Buffer.from(canonical(tamperedPayload)).toString("base64url") + "." + signature;
  const tamperResult = await post(guestEndpoint("pharmacokinetics"), { action: "advance", continuation: tampered }, { cookie: cookieA, status: 403 });
  assert.equal(tamperResult.response.status, 403, "continuation tampering is rejected");

  const cookieValue = cookieA.split("=")[1];
  const [, , nonce] = cookieValue.split(".");
  const oldIssuedAt = Date.now() - 25 * 60 * 60 * 1000;
  const sessionText = `p2-finals-guest-session-v1:${oldIssuedAt}.${nonce}`;
  const derived = createHash("sha256").update(`P2 Finals HMAC v1\0guest-session-v1\0${signingSecret}`).digest();
  const oldSignature = await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), new TextEncoder().encode(sessionText));
  const expiredCookie = `p2_finals_guest=${oldIssuedAt}.${nonce}.${Buffer.from(oldSignature).toString("base64url")}`;
  const expired = await post(guestEndpoint("pharmacokinetics"), { action: "advance", continuation: createdA.body.continuation }, { cookie: expiredCookie, status: 403 });
  assert.equal(expired.response.status, 403, "expired signed sessions cannot resume a continuation");

  // A still-valid legacy session and continuation are upgraded without losing the draft.
  const legacyIssued = Date.now() - 60_000;
  const legacyBody = `p2-finals-guest-session-v1:${legacyIssued}.${nonce}`;
  const legacySignature = await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), new TextEncoder().encode(legacyBody));
  const legacyCookie = `p2_finals_guest=${legacyIssued}.${nonce}.${Buffer.from(legacySignature).toString("base64url")}`;
  const legacyBuild = JSON.parse(decoded);
  legacyBuild.expiresAt = legacyIssued + 24 * 60 * 60 * 1000;
  const legacyText = canonical(legacyBuild);
  const buildKey = createHash("sha256").update(`P2 Finals HMAC v1\0guest-continuation-v1\0${signingSecret}`).digest();
  const buildMac = await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", buildKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), new TextEncoder().encode(legacyText));
  const legacyToken = Buffer.from(legacyText).toString("base64url") + "." + Buffer.from(buildMac).toString("base64url");
  const upgraded = await post(guestEndpoint("pharmacokinetics"), { action: "resume", continuation: legacyToken }, { cookie: legacyCookie, status: 200 });
  assert.match(cookieFrom(upgraded.response), /^p2_finals_guest=v2\./);
  const upgradedBuild = JSON.parse(Buffer.from(upgraded.body.continuation.split(".")[0], "base64url").toString("utf8"));
  assert.ok(upgradedBuild.expiresAt > Date.now() + 300 * 24 * 60 * 60 * 1000, "guest capability renews beyond 24 hours");
  assert.equal(upgradedBuild.id, artifactId);

  const tooLarge = await post(guestEndpoint("pharmacokinetics"), "{" + " ".repeat(2_000_001), { cookie: cookieA, status: 413 });
  assert.equal(tooLarge.response.status, 413, "oversized bodies are rejected before parsing");

  const completionStepId = crypto.randomUUID();
  const completionPayload = { action: "advance", continuation: createdA.body.continuation, stepId: completionStepId };
  const completionAttempts = await Promise.all(Array.from({ length: 5 }, () =>
    post(guestEndpoint("pharmacokinetics"), completionPayload, { cookie: cookieA, status: [200, 202] })));
  const completed = completionAttempts.find(({ response }) => response.status === 200);
  assert.ok(completed, "one concurrent guest step must commit");
  const cachedCompletion = await post(guestEndpoint("pharmacokinetics"), completionPayload, { cookie: cookieA, status: 200 });
  assert.equal(cachedCompletion.body.artifact, completed.body.artifact, "a replayed guest step returns the cached signed artifact");
  const staleCompletion = await post(guestEndpoint("pharmacokinetics"),
    { ...completionPayload, stepId: crypto.randomUUID() }, { cookie: cookieA, status: 409 });
  assert.equal(staleCompletion.response.status, 409, "an already-consumed continuation cannot branch under a new step ID");
  assert.equal(completed.body.build.status, "ready", "calculation-only guest exams finish with an AI-authored stem");
  const artifact = completed.body.artifact;
  assert.ok(artifact && artifact !== createdA.body.continuation, "completed artifact uses the separate durable signature domain");
  assert.equal((await post(guestEndpoint("pharmacokinetics"), { action: "advance", continuation: artifact }, { cookie: cookieA, status: 403 })).response.status, 403,
    "durable artifacts cannot be replayed as continuations");
  const question = (await (async () => {
    const payload = JSON.parse(Buffer.from(artifact.split(".")[0], "base64url").toString("utf8"));
    return payload.questions[0];
  })());
  assert.match(question.stem, /^A fictional study reports/);
  const now = Date.now();
  const localAttempt = { id: crypto.randomUUID(), guestAIId: artifactId, mode: "exam", createdAt: now - 1000, updatedAt: now - 50,
    deadline: now + 60 * 60_000, submittedAt: now - 50,
    answers: { [question.id]: { [question.fields[0].id]: question.fields[0].expected } }, flags: [question.id], checked: [], cursor: 0 };
  const importUrl = origin + "/api/guest/import-exam";
  assert.equal((await post(importUrl, { artifact, attempts: [localAttempt] }, { status: 401 })).response.status, 401,
    "durable artifact import requires an account");
  const importA = await post(importUrl, { artifact, attempts: [localAttempt] }, { user: "alice", status: 201 });
  assert.deepEqual(importA.body.acknowledgedArtifactIds, [artifactId]);
  assert.deepEqual(importA.body.acknowledgedIds, [localAttempt.id]);
  assert.equal(importA.body.exam.artifactId, artifactId);
  const importedExamId = importA.body.exam.id;
  const retryA = await post(importUrl, { artifact, attempts: [localAttempt] }, { user: "alice", status: 201 });
  assert.equal(retryA.body.exam.id, importedExamId, "lost-response retry reuses the same imported exam");
  assert.deepEqual(retryA.body.acknowledgedIds, [localAttempt.id], "lost-response retry acknowledges the original guest attempt ID");
  const examCount = await db.prepare("SELECT COUNT(*) AS total FROM finals_custom_exams WHERE id=?").bind(importedExamId).first();
  assert.equal(examCount.total, 1, "artifact retry does not create duplicate exams");
  const attemptCount = await db.prepare("SELECT COUNT(*) AS total FROM finals_attempts WHERE user_id='alice' AND custom_exam_id=?").bind(importedExamId).first();
  assert.equal(attemptCount.total, 1, "attempt retry does not create duplicate attempts");
  const savedAttempt = await worker.dispatchFetch(`${origin}/api/finals/pharmacokinetics?view=attempt&id=${retryA.body.acknowledgedIds[0]}`, { headers: authHeaders("alice") });
  assert.equal(savedAttempt.status, 404, "account imported attempt uses an account-scoped ID, not the browser ID");
  const internalAttempt = await db.prepare("SELECT id,score,review_synced FROM finals_attempts WHERE user_id='alice' AND custom_exam_id=?").bind(importedExamId).first();
  assert.deepEqual(importA.body.importedIds, { [localAttempt.id]: internalAttempt.id }, "initial AI exam import returns browser-to-account attempt ID map");
  assert.deepEqual(retryA.body.importedIds, { [localAttempt.id]: internalAttempt.id }, "idempotent AI exam retry returns the same attempt ID map");
  assert.equal(internalAttempt.score, 1, "imported generated attempt is regraded from artifact questions");
  assert.equal(internalAttempt.review_synced, 1, "submitted generated attempt is synced into account review state");
  const aiReviewDrillBase = {
    id: crypto.randomUUID(), course: "pharmacokinetics", kind: "review", title: "Retry missed questions", mode: "study",
    createdAt: now - 40, updatedAt: now - 10, deadline: null, submittedAt: now - 10,
    questionIds: [question.id],
    answers: { [question.id]: { [question.fields[0].id]: question.fields[0].expected } },
    flags: [], checked: [question.id], cursor: 0,
  };
  const unmappedAiReview = await post(`${origin}/api/guest/import-drill`, {
    version: 1, records: [{ ...aiReviewDrillBase, reviewSources: [localAttempt.id] }],
  }, { user: "alice", status: 404 });
  assert.equal(unmappedAiReview.response.status, 404, "unmapped raw browser AI attempt IDs are rejected by drill import");
  const mappedAiReviewPayload = {
    version: 1, records: [{ ...aiReviewDrillBase, reviewSources: [importA.body.importedIds[localAttempt.id]] }],
  };
  const mappedAiReview = await post(`${origin}/api/guest/import-drill`, mappedAiReviewPayload, { user: "alice", status: 200 });
  assert.deepEqual(mappedAiReview.body.acknowledgedIds, [aiReviewDrillBase.id], "AI-sourced review drill imports with remapped account attempt ID");
  const savedAiReview = await (await worker.dispatchFetch(`${origin}/api/finals/pharmacokinetics?view=attempt&id=${aiReviewDrillBase.id}`,
    { headers: authHeaders("alice") })).json();
  assert.equal(savedAiReview.score, 1, "imported AI-sourced review drill is graded from stored AI attempt questions");
  assert.equal(savedAiReview.total, 1);
  const crossAccountAiReview = await post(`${origin}/api/guest/import-drill`, {
    version: 1, records: [{ ...aiReviewDrillBase, id: crypto.randomUUID(), reviewSources: [importA.body.importedIds[localAttempt.id]] }],
  }, { user: "bob", status: 404 });
  assert.equal(crossAccountAiReview.response.status, 404, "remapped AI attempt IDs remain isolated per user account");
  const bobImport = await post(importUrl, { artifact }, { user: "bob", status: 201 });
  assert.deepEqual(bobImport.body.importedIds, {}, "exam import without attempts returns an empty importedIds map");
  assert.notEqual(bobImport.body.exam.id, importedExamId, "artifact imports are isolated per account");

  async function oldDraft(token) {
    const obj=JSON.parse(Buffer.from(token.split(".")[0],"base64url").toString());
    assert.equal(obj.state.settings.grounded,true);
    delete obj.state.settings.grounded;
    const text=canonical(obj);
    const mac=await crypto.subtle.sign("HMAC",await crypto.subtle.importKey("raw",buildKey,{name:"HMAC",hash:"SHA-256"},false,["sign"]),new TextEncoder().encode(text));
    return Buffer.from(text).toString("base64url")+"."+Buffer.from(mac).toString("base64url");
  }
  // A different lecture is required: every page in the first lecture is now available.
  const generalObjective = courseData.objectives.find(o => o.topic !== objective.topic &&
    !o.evidencePages.some(p => [pinned.documentId, premade.sources[0].documentId].includes(p.documentId)));
  const knowledgeSettings = { total: 1, multipleChoice: 1, calculations: 0, mode: "study", focus: { kind: "objectives", ids: [generalObjective.id] } };
  const knowledgeId = crypto.randomUUID();
  const knowledgeCreate = await post(guestEndpoint(course), { action: "create", id: knowledgeId, title: "Knowledge fallback", settings: knowledgeSettings }, { status: 201 });
  const knowledgeCookie = cookieFrom(knowledgeCreate.response);
  const proposal = await post(guestEndpoint(course), { action: "advance", continuation: await oldDraft(knowledgeCreate.body.continuation) }, { cookie: knowledgeCookie, status: 200 });
  assert.equal(proposal.body.build.readyCount, 0, "a generated question is not public before its second check");
  const checked = await post(guestEndpoint(course), { action: "advance", continuation: proposal.body.continuation }, { cookie: knowledgeCookie, status: 200 });
  assert.equal(checked.body.build.status, "ready");
  const knowledgeArtifact = JSON.parse(Buffer.from(checked.body.artifact.split(".")[0], "base64url").toString("utf8"));
  assert.equal(knowledgeArtifact.questions[0].provenance, "general-knowledge");
  assert.deepEqual(knowledgeArtifact.questions[0].sources, [], "knowledge provenance has no fabricated citations");
  assert.match(knowledgeArtifact.questions[0].rationale, /^General subject knowledge check:/);
  const importedKnowledge = await post(importUrl, { artifact: checked.body.artifact }, { user: "knowledge-import", status: 201 });
  assert.deepEqual(importedKnowledge.body.acknowledgedArtifactIds, [knowledgeId], "artifact import accepts signed knowledge provenance");

  knowledgeVerificationMode = "mismatch";
  const rejectedCreate = await post(guestEndpoint(course), { action: "create", id: crypto.randomUUID(), title: "Rejected answer", settings: knowledgeSettings }, { status: 201 });
  const rejectedCookie = cookieFrom(rejectedCreate.response);
  const rejectedProposal = await post(guestEndpoint(course), { action: "advance", continuation: await oldDraft(rejectedCreate.body.continuation) }, { cookie: rejectedCookie, status: 200 });
  const rejectedCheck = await post(guestEndpoint(course), { action: "advance", continuation: rejectedProposal.body.continuation }, { cookie: rejectedCookie, status: 200 });
  assert.equal(rejectedCheck.body.build.readyCount, 0, "mismatched second-model answers are not accepted");
  assert.equal(rejectedCheck.body.artifact, undefined, "unverified questions do not enter a signed artifact");
  knowledgeVerificationMode = "correct";

  const builderId = "builder-after-guest-quota";
  const customEndpoint = origin + `/api/finals/${course}/custom-exams`;
  const builderCreate = await post(customEndpoint, { action: "create", id: crypto.randomUUID(), title: "Builder quota isolation",
    settings: { total: 1, multipleChoice: 1, calculations: 0, mode: "study", focus: { kind: "objectives", ids: [objective.id] } } }, { user: builderId, status: 201 });
  await post(customEndpoint, { action: "advance", id: builderCreate.body.id }, { user: builderId, status: 200 });
  const builderCalls = await db.prepare("SELECT COUNT(*) AS total FROM finals_ai_calls WHERE pool='builder'").first();
  assert.equal(builderCalls.total, 1, "guests reaching their own site cap do not exhaust the independent builder pool");

  const fallbackSecretWorker = new Miniflare({
    modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: fileURLToPath(new URL(file, server)) })),
    modulesRoot: fileURLToPath(server), compatibilityDate: "2026-05-15", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "guest-ai-fallback-signing" }, r2Buckets: ["COURSE_PDFS"],
    bindings: { OU_LITELLM_API_KEY: "fixture-ou-key", SUPABASE_URL: supabaseOrigin, SUPABASE_SECRET_KEY: "fixture-supabase-key" },
    async outboundService(request) {
      if (request.url.startsWith(supabaseOrigin)) return handleSupabase(request);
      return new Response("Unexpected outbound request", { status: 500 });
    },
  });
  try {
    const status = await fallbackSecretWorker.dispatchFetch(guestEndpoint("pharmacokinetics"));
    assert.equal(status.status, 200);
    assert.equal((await status.json()).available, true, "guest signing falls back to the configured provider secret");
    const response = await fallbackSecretWorker.dispatchFetch(guestEndpoint("pharmacokinetics"), {
      method: "POST", headers: headers(), body: JSON.stringify({ action: "create", id: crypto.randomUUID(), title: "No signing secret", settings: calcSettings }),
    });
    assert.equal(response.status, 201, "guest drafts can be signed with the existing server-only provider secret");
  } finally { await fallbackSecretWorker.dispose(); }

  console.log("Guest AI worker checks passed: source exhaustion, partial-exam acceptance, legacy hybrid compatibility, cross-origin access, session capability, tampering, expiry, quota concurrency, durable artifacts, and per-account import.");
} finally { await worker.dispose(); }
