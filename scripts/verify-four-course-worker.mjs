import {solution} from "./fixture-course.mjs";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const courses = [
  "pharmaceutical-biotechnology",
  "pharmaceutical-care-i-health-module",
  "public-health-policy",
  "principles-of-drug-action-ii",
];
const chunks = (await readdir(server, { recursive: true }))
  .filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const rightOption = "The blue classroom card";
const proof = "The blue classroom card is the marked reference.";
const authoredProof = "Health outcomes depend on treatment and characteristics of the patient and the setting.";
const options = [rightOption, "The red classroom card", "The green classroom card", "The purple classroom card"];
let expectedCall;
let calls = 0;
let upstreamError;

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "four-course-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    STUDY_AI_API_KEY: "fixture-token",
    FINALS_MAINTENANCE: "true",
    GUIDED_LEARNING_OWNER_ID: "fixture-owner",
  },
  async outboundService(request) {
    try {
      assert.equal(request.url, "https://litellm.lib.ou.edu/v1/chat/completions");
      assert.ok(expectedCall, "Unexpected provider call");
      const { messages } = await request.json();
      const context = JSON.parse(messages[1].content);
      const { kind, marker, objective } = expectedCall;
      ++calls;
      let content;
      if (context.task?.startsWith("Write ") && !context.evidence) {
        assert.ok(kind === "wrong-quote" || kind === "knowledge-proposal", kind);
        assert.equal(context.objective, objective.title);
        content = { items: [{ stem: "A stable foundational example asks which classroom card is the marked reference.",
          options, answer: 0 }] };
      } else if (context.task?.startsWith("Independently check ")) {
        assert.equal(kind, "knowledge-verification");
        assert.equal(context.objective, objective.title);
        content = { items: context.items.map((item) => {
          const answer = "ABCDE"[item.options.indexOf(rightOption)];
          assert.ok(answer);
          return { i: item.i, decision: "verified", answer, confidence: 1,
            rationale: "The classroom card is the marked foundational reference." };
        }) };
      } else if (kind === "proposal" || kind === "rate-limit") {
        assert.match(context.task, /^Write (?:exactly )?1 original/);
        assert.equal(context.objective, objective.title);
        assert.equal(context.evidence.length, 1);
        const [[citation, snippet]] = context.evidence;
        assert.ok(snippet.includes(marker) && snippet.includes(proof), snippet);
        if (kind === "rate-limit") {
          return Response.json({ error: { code: "rate_limit", message: "Synthetic provider rate limit" } }, { status: 429, headers: { "Retry-After": "0" } });
        }
        content = { items: [{ stem: "Which classroom card is the marked reference for this example?",
          options:context.task.includes("five-option")?[...options,"The orange classroom card"]:options, answer: 0, citation }] };
      } else {
        assert.ok(kind === "verification" || kind === "wrong-quote", kind);
        assert.match(context.task, /^Solve each question independently/);
        assert.equal(context.objective, objective.title);
        assert.equal(context.items.length, 1);
        const [{ i, options: shuffled, citation }] = context.items;
        const snippet = context.evidence.find(([id]) => id === citation)?.[1];
        assert.ok(snippet?.includes(proof), snippet);
        const answer = "ABCDE"[shuffled.indexOf(rightOption)];
        assert.ok(answer);
        content = { items: [{ i, answer,...solution(shuffled), quote: kind === "wrong-quote" ? "This excerpt was invented by the model." : proof }] };
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }] });
    } catch (error) {
      upstreamError ??= error;
      return Response.json({ error: { message: "The test fixture rejected this request" } }, { status: 500 });
    }
  },
});

const owner = "fixture-owner";
const learner = "fixture-learner";
const outsider = "fixture-outsider";
const api = (course) => "http://localhost/api/finals/" + course;
const custom = (course) => api(course) + "/custom-exams";

function fetchWorker(url, { user = learner, method = "GET", body, contentType } = {}) {
  const headers = user ? { "oai-authenticated-user-id": user, "oai-authenticated-user-email": user + "@sites.test" } : {};
  if (contentType) headers["Content-Type"] = contentType;
  return worker.dispatchFetch(url, { method, headers, body });
}

async function status(url, expected, init) {
  const response = await fetchWorker(url, init);
  if (upstreamError) throw upstreamError;
  assert.equal(response.status, expected, url + " " + (await response.clone().text()).slice(0, 700));
  return response;
}

async function get(url, expected = 200, user = learner) {
  return (await status(url, expected, { user })).json();
}

async function post(url, payload, expected = 200, user = learner) {
  return status(url, expected, { user, method: "POST", contentType: "application/json", body: JSON.stringify(payload) });
}

async function withProvider(kind, fixture, run, expectedCalls = 1) {
  const before = calls;
  expectedCall = { kind, ...fixture };
  try {
    const result = await run();
    if (upstreamError) throw upstreamError;
    assert.equal(calls, before + expectedCalls, kind);
    return result;
  } finally {
    expectedCall = undefined;
  }
}

async function importFixture(course, index, bucket, expectUnavailable = true) {
  const data = JSON.parse(await readFile(new URL("../data/" + course + ".json", import.meta.url), "utf8"));
  const objective = data.objectives.find(o => !data.finalScope?.excludedObjectiveIds.includes(o.id));
  const pinned = objective.evidencePages?.find(({ page }) => page > 1) ?? objective.evidencePages?.[0];
  const document = data.documents.find(({ id }) => id === pinned?.documentId) ??
    data.documents.find(({ kind, group }) => kind !== "scope-guide" && !kind.includes("key") && group === objective.topic);
  assert.ok(document, objective.id + " has no matched teaching document");
  const page = pinned?.page ?? Math.min(2, document.pages);
  const marker = "classroomscope" + ["alpha", "bravo", "charlie", "delta"][index];
  const documents = data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages }));
  const guide = data.documents.find(({ kind }) => kind === "scope-guide");
  const pages = documents.flatMap(({ id, pages }) => Array.from({ length: pages }, (_, i) => {
    const matches = id === document.id && i + 1 === page;
    const isGuide = id === guide?.id && i === 0;
    return { documentId: id, page: i + 1, purpose: matches || isGuide ? "teaching" : "noncontent",
      text: matches ? proof + " " + marker + ". " + objective.title +
        (course === "public-health-policy" ? " " + authoredProof : "") : isGuide ? objective.title + " Omit this scope-only guide." : "" };
  }));
  const upload = "http://localhost/api/finals-admin?course=" + course + "&action=import-corpus";
  await post(upload, { course, documents, pages }, 403);
  if (expectUnavailable) await post(upload, { course, documents, pages }, 409, owner);
  // Emulate the objects created by the hash-checking upload route without requiring private files.
  const bytes = "%PDF-1.4\n% Fixture " + marker + "\n%%EOF\n";
  for (const original of documents) {
    await bucket.put("finals/" + course + "/" + original.id + "/" + original.sha256 + ".pdf", bytes);
  }
  await bucket.put("finals-index/" + course + "/corpus.json", JSON.stringify({ course, documents, pages }),
    { customMetadata: { revision: "synthetic-stale", manifest: "wrong-manifest" } });
  if (expectUnavailable) {
    const staleBuilder = await get(custom(course));
    assert.equal(staleBuilder.generationReady, true, course);
    assert.equal(staleBuilder.generationMode, "hybrid", course);
    assert.equal((await get(api(course) + "?view=chats")).corpusReady, false, course);
  }
  await post(upload, { course, documents, pages: pages.slice(1) }, 400, owner);
  const result = await post(upload, { course, documents, pages }, 200, owner);
  const imported = await result.json();
  assert.equal(imported.documents, documents.length);
  assert.equal(imported.pages, pages.length);
  const source = { documentId: document.id, page, label: document.title + " · p. " + page };
  return { course, objective, objectiveIds: data.objectives.map(({ id }) => id), source, marker, bytes, starterItems: data.exams.V1 };
}

try {
  const database = await worker.getD1Database("DB");
  for (const migration of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_").sort()) {
    const sql = await readFile(new URL("../drizzle/" + migration, import.meta.url), "utf8");
    await database.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)
      .map((part) => database.prepare(part)));
  }
  const bucket = await worker.getR2Bucket("BUCKET");
  const fixtures = [];
  for (const [index, course] of courses.entries()) {
    await status(custom(course), 401, { user: null });
    const bundled = course === "public-health-policy";
    const beforeIndex = await get(custom(course));
    assert.equal(beforeIndex.generationReady, true, course);
    assert.equal(beforeIndex.generationMode, bundled ? "grounded" : "hybrid", course);
    assert.equal((await get(api(course) + "?view=chats")).corpusReady, bundled ? undefined : false, course);
    fixtures.push(await importFixture(course, index, bucket, !bundled));
    const afterIndex = await get(custom(course));
    assert.equal(afterIndex.generationReady, true, course);
    assert.equal(afterIndex.generationMode, "grounded", course);
  }

  for (const [index, fixture] of fixtures.entries()) {
    const { course, marker, objective, source, bytes } = fixture;
    const adjacent = fixtures[(index + 1) % fixtures.length];
    const materials = await get(api(course) + "?view=materials&q=" + encodeURIComponent(marker));
    assert.ok(materials.matches.some((item) => item.source.documentId === source.documentId));
    assert.ok((await get(api(course) + "?view=materials&q=" + encodeURIComponent(adjacent.marker))).matches.every((item) => !item.text.includes(adjacent.marker)));
    assert.equal((await get(api(course) + "?view=chats")).corpusReady, course === "public-health-policy" ? undefined : true);
    const archivedChatId = crypto.randomUUID();
    const archivedMessages = [
      { id: crypto.randomUUID(), role: "student", mode: "ask", text: marker },
      { id: crypto.randomUUID(), role: "tutor", mode: "ask", text: proof },
    ];
    await database.prepare("INSERT INTO finals_chats (id,user_id,course,title,updated_at,messages) VALUES (?,?,?,?,?,?)")
      .bind(archivedChatId, learner, course, "Archived fixture", Date.now(), JSON.stringify(archivedMessages)).run();
    const archivedChat = await get(api(course) + "?view=chat&id=" + archivedChatId);
    assert.equal(archivedChat.title, "Archived fixture");
    assert.deepEqual(archivedChat.messages, archivedMessages);
    assert.ok((await get(api(course) + "?view=chats")).chats.some(({ id }) => id === archivedChatId));
    await get(api(course) + "?view=chat&id=" + archivedChatId, 404, outsider);
    await get(api(adjacent.course) + "?view=chat&id=" + archivedChatId, 404);
    await post(api(course), { action: "deleteChat", chatId: archivedChatId }, 200);
    await get(api(course) + "?view=chat&id=" + archivedChatId, 404);
    const starter = await (await post(api(course), { action: "start", id: crypto.randomUUID(), mode: "exam", version: "V1" }, 200)).json();
    assert.equal(starter.title, "Practice exam V1");
    assert.equal(starter.total, fixture.starterItems.length);
    const quick = await (await post(api(course), { action: "start", id: crypto.randomUUID(), mode: "study", focus: "mixed" }, 200)).json();
    assert.equal(quick.total, 10);
    const pdf = api(course) + "/file/" + source.documentId;
    await status(pdf, 200, { user: null });
    const opened = await status(pdf + "#page=" + source.page, 200);
    assert.equal(opened.headers.get("content-type"), "application/pdf");
    assert.match(opened.headers.get("content-disposition"), /^inline;/);
    assert.equal(await opened.text(), bytes);
    await status(pdf + "?download=1", 200, { user: null });
    const downloaded = await status(pdf + "?download=1", 200);
    assert.equal(downloaded.headers.get("content-type"), "application/pdf");
    assert.match(downloaded.headers.get("content-disposition"), /^attachment; filename\*=/);
    assert.equal(await downloaded.text(), bytes);

    if (course === "public-health-policy") {
      const onFixturePage = ({ documentId, page }) => documentId === source.documentId && page === source.page;
      const authored = fixture.starterItems.find((item) => item.sources.some(onFixturePage));
      assert.ok(authored);
      const student = "authored-learner";
      const id = crypto.randomUUID();
      const original = await (await post(api(course), { action: "start", id, mode: "exam", version: "V1" }, 200, student)).json();
      const wrong = [..."ABCD"].find((choice) => choice !== authored.answer);
      const savedAnswer = await (await post(api(course), { action: "save", id, revision: original.revision,
        qid: authored.id, answer: wrong }, 200, student)).json();
      const submitted = await (await post(api(course), { action: "submit", id, revision: savedAnswer.revision }, 200, student)).json();
      assert.equal(submitted.feedback[authored.id].response, wrong);
      assert.equal(submitted.feedback[authored.id].answer, authored.answer);
      assert.equal(submitted.feedback[authored.id].rationale, authored.rationale);
      assert.deepEqual(submitted.feedback[authored.id].sources, authored.sources);
    }

    const create = { action: "create", id: crypto.randomUUID(), title: "Fixture exercise",
      settings: { total: 1, multipleChoice: 1, calculations: 0, mode: "exam", minutes: 20,
        focus: { kind: "objectives", ids: [objective.id] } } };
    if (course !== "public-health-policy")
      await post(custom(course), { ...create,
        settings: { ...create.settings, multipleChoice: 0, calculations: 1 } }, 400);
    const unrelatedId = fixtures.flatMap(({ objectiveIds }) => objectiveIds)
      .find((id) => !fixture.objectiveIds.includes(id));
    assert.ok(unrelatedId);
    await post(custom(course), { ...create, settings: { ...create.settings,
      focus: { kind: "objectives", ids: [unrelatedId] } } }, 400);
    const saved = await (await post(custom(course), create, 201)).json();
    assert.equal(saved.status, "building");
    assert.equal(saved.readyCount, 0);
    await get(custom(course) + "?id=" + create.id, 404, outsider);
    await get(custom(adjacent.course) + "?id=" + create.id, 404);
    const advance = async () => (await post(custom(course), { action: "advance", id: create.id })).json();
    if (index === 0) {
      const paused = await withProvider("rate-limit", fixture, advance);
      assert.equal(paused.status, "paused");
      assert.equal(paused.readyCount, 0);
      assert.match(paused.issue, /paused/i);
      const resumed = await (await post(custom(course), { action: "resume", id: create.id })).json();
      assert.equal(resumed.status, "building");
    }
    const pending = await withProvider("proposal", fixture, advance);
    assert.equal(pending.readyCount, 0);
    assert.equal(pending.status, "building");
    let ready;
    if (course === "pharmaceutical-care-i-health-module") {
      const unverified = await withProvider("wrong-quote", fixture, advance);
      assert.equal(unverified.status, "building");
      assert.equal(unverified.readyCount, 0);
      const fallback = await withProvider("proposal", fixture, advance);
      assert.equal(fallback.status, "building");
      assert.equal(fallback.readyCount, 0);
      ready = await withProvider("verification", fixture, advance);
    } else {
      ready = await withProvider("verification", fixture, advance);
    }
    assert.equal(ready.status, "ready");
    assert.equal(ready.readyCount, 1);

    const id = crypto.randomUUID();
    const start = { action: "start", id, mode: "exam", customExamId: create.id };
    const attempt = await (await post(api(course), start)).json();
    const [question] = attempt.questions;
    assert.equal(attempt.deadline - attempt.createdAt, 20 * 60_000);
    assert.ok(!("answer" in question) && !("rationale" in question) && !("sources" in question));
    assert.deepEqual(attempt.feedback, {});
    await get(api(course) + "?view=attempt&id=" + id, 404, outsider);
    await get(api(adjacent.course) + "?view=attempt&id=" + id, 404);
    const answer = "ABCDE"[question.options.indexOf(rightOption)];
    assert.ok(answer);
    const wrongAnswer = [..."ABCD"].find((choice) => choice !== answer);
    const checked = await (await post(api(course), { action: "save", id, revision: attempt.revision,
      qid: question.id, answer: wrongAnswer, flagged: true })).json();
    assert.deepEqual(checked.feedback, {});
    const submitted = await (await post(api(course), { action: "submit", id, revision: checked.revision })).json();
    assert.equal(submitted.score, 0);
    const retryId = crypto.randomUUID();
    const retry = await post(api(course), { action: "start", id: retryId, mode: "study", sourceAttemptId: id });
    assert.equal(retry.status, 200, await retry.clone().text());
    const retryAttempt = await retry.json();
    assert.deepEqual(retryAttempt.questions.map(({ id }) => id), [question.id]);
    assert.deepEqual(retryAttempt.feedback, {});
    const knowledgeQuestion = question.provenance === "general-knowledge";
    assert.equal(submitted.feedback[question.id].answer, answer);
    if (knowledgeQuestion) assert.match(submitted.feedback[question.id].rationale, /^General subject knowledge check:/);
    else assert.ok(submitted.feedback[question.id].rationale.includes("“"+proof+"”"));
    assert.deepEqual(submitted.feedback[question.id].sources, knowledgeQuestion ? [] : [source]);
    assert.equal(submitted.objectives[0].id, objective.id);
    assert.equal((await get(custom(course) + "?id=" + create.id)).latestSubmittedAttemptId, id);
    const review = await get(api(course) + "?view=review");
    assert.equal(review.items[0].id, question.id);
    assert.equal(review.items[0].flagged, true);
    assert.deepEqual(review.objectives.map(({ id, total, correct }) => ({ id, total, correct })),
      [{ id: objective.id, total: 1, correct: 0 }]);
    const beforeReviewCalls = calls;
    const drillId = crypto.randomUUID();
    const drill = await (await post(api(course), { action: "start", id: drillId, mode: "exam", minutes: 10, focus: "review" })).json();
    assert.equal(drill.mode, "study");
    assert.equal(drill.deadline, null);
    assert.equal(drill.questions.length, 1);
    assert.equal(drill.questions[0].id, question.id);
    await get(api(course) + "?view=attempt&id=" + drillId, 404, outsider);
    await get(api(adjacent.course) + "?view=attempt&id=" + drillId, 404);
    const marked = await (await post(api(course), { action: "save", id: drillId, revision: drill.revision,
      qid: question.id, answer: wrongAnswer, check: true })).json();
    if (knowledgeQuestion) assert.match(marked.feedback[question.id].rationale, /^General subject knowledge check:/);
    else assert.match(marked.feedback[question.id].rationale,/Common pitfall/);
    assert.deepEqual(marked.feedback[question.id].sources, knowledgeQuestion ? [] : [source]);
    assert.equal(calls, beforeReviewCalls, "Review drill must not call AI");
    const attempts = await get(api(course) + "?view=attempts");
    assert.ok(attempts.attempts.some((item) => item.id === id));
    assert.equal(attempts.attempts.find((item) => item.id === id).score, 0);
    assert.ok((await get(api(adjacent.course) + "?view=review")).items.every((item) => item.id !== question.id));
    assert.deepEqual((await get(api(course) + "?view=review", 200, outsider)).items, []);

    console.log("Verified generated exam, citation, grading, feature access, and isolation for " + course);
  }
  for (const legacy of ["pharmacy-practice-iii", "pharmacokinetics"]) {
    await get(api(legacy) + "?view=chats");
    await get(api(legacy) + "?view=materials&q=exam");
    const attempt = await (await post(api(legacy), { action: "start", id: crypto.randomUUID(),
      mode: "exam", version: "V1" })).json();
    assert.ok(attempt.total > 1, legacy);
  }
  // Only custom-exam builder generation (including the rate-limit retry and failed-quote retry) calls the provider.
  assert.equal(calls, courses.length * 2 + 3);
  console.log("Verified both existing courses retain Materials, chat archive, and preset exam APIs.");
} finally {
  await worker.dispose();
}
