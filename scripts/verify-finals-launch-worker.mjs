import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true }))
  .filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule", path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "launch-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    FINALS_LIVE_AI: "false", FINALS_MAINTENANCE: "false",
    STUDY_AI_API_KEY: "fixture-unused", GUIDED_LEARNING_OWNER_ID: "launch-owner",
  },
  async outboundService() {
    throw new Error("The launch fallback must never contact the model provider");
  },
});

const courses = [
  "pharmacy-practice-iii", "pharmacokinetics", "pharmaceutical-biotechnology",
  "pharmaceutical-care-i-health-module", "public-health-policy", "principles-of-drug-action-ii",
];
const origin = "http://localhost";
const examData = await Promise.all(courses.map(async (course) =>
  JSON.parse(await readFile(new URL("../data/" + course + ".json", import.meta.url), "utf8"))));
const owner = "launch-owner";

function request(path, user, payload) {
  const headers = { "Content-Type": "application/json" };
  if (user) {
    headers["oai-authenticated-user-id"] = user;
    headers["oai-authenticated-user-email"] = user + "@sites.test";
  }
  return worker.dispatchFetch(origin + path, {
    method: payload ? "POST" : "GET", headers, body: payload && JSON.stringify(payload),
  });
}

async function getJson(path, user, expected = 200, payload) {
  const response = await request(path, user, payload);
  const data = await response.json();
  assert.equal(response.status, expected, JSON.stringify(data));
  return data;
}

async function exerciseStudent(index) {
  const user = "student-" + index;
  const courseIndex = index % courses.length;
  const course = courses[courseIndex];
  const api = "/api/finals/" + course;
  const id = crypto.randomUUID();
  const initial = await getJson(api, user, 200, { action: "start", id, mode: "exam", version: "V1" });
  const first = initial.questions[0];
  assert.ok(!("answer" in first) && !("rationale" in first));
  const correct = examData[courseIndex].exams.V1.find((question) => question.id === first.id).answer;
  assert.ok(["A", "B", "C", "D", "E"].includes(correct));
  const latest = await getJson(api, user, 200, {
    action: "save", id, revision: initial.revision, qid: first.id, answer: correct, flagged: true,
  });
  assert.equal((await getJson(api + "?view=attempt&id=" + id, user)).answers[first.id], correct);
  await getJson(api + "?view=attempt&id=" + id, "other-student", 404);
  const submitted = await getJson(api, user, 200, { action: "submit", id, revision: latest.revision });
  assert.equal(submitted.score, 1);
  assert.ok(submitted.feedback[first.id].rationale);
  const review = await getJson(api + "?view=review", user);
  assert.ok(review.items.some((item) => item.id === first.id && item.flagged));
  if (index < courses.length) {
    assert.equal(review.hasSubmissions, true);
    assert.equal(review.coverage.length, examData[courseIndex].objectives.length);
    assert.ok(review.coverage.some((item) => item.answered === 0 && item.drillAvailable));
    assert.ok(review.coverage.some((item) => item.answered === 1 && item.correct === 1));
    const retry = (sourceAttemptId) => ({ action: "start", id: crypto.randomUUID(), mode: "study", sourceAttemptId });
    const misses = await getJson(api, user, 200, retry(id));
    assert.equal(misses.deadline, null);
    assert.equal(misses.mode, "study");
    assert.deepEqual(misses.questions.map((q) => q.id), submitted.questions.slice(1).map((q) => q.id));
    assert.deepEqual(misses.feedback, {});
    await getJson(api, "other-student", 404, retry(id));
    await getJson("/api/finals/" + courses[(courseIndex + 1) % courses.length], user, 404, retry(id));
    await getJson(api, user, 409, retry(misses.id));
    const filtered = (reviewFilter) => ({ action: "start", id: crypto.randomUUID(), mode: "study", focus: "review", reviewFilter });
    const flagged = await getJson(api, user, 200, filtered("flagged"));
    assert.deepEqual(flagged.questions.map((q) => q.id), [first.id]);
    const missed = await getJson(api, user, 200, filtered("missed"));
    assert.equal(missed.total, 15);
    assert.ok(missed.questions.every((q) => q.id !== first.id));
    const drill = await getJson(api, user, 200, { action: "start", id: crypto.randomUUID(), mode: "study", focus: "mixed" });
    assert.equal(drill.total, 10);
    const unseen = (examData[courseIndex].drills ?? []).map(({ id }) => id);
    if (course === "pharmaceutical-care-i-health-module") {
      const practiced = new Set(submitted.questions.map(({ id }) => id));
      assert.ok(drill.questions.every(({ id }) => !practiced.has(id)));
    } else if (course !== "public-health-policy" && unseen.length >= 10) {
      const known = new Set([...Object.values(examData[courseIndex].exams).flat(), ...(examData[courseIndex].drills ?? [])]
        .map(({ id }) => id));
      assert.ok(drill.questions.every(({ id }) => known.has(id)));
    }
    const builder = api + "/custom-exams";
    assert.equal((await getJson(builder, user)).generationReady, false);
    await getJson(builder, user, 503, {
      action: "create", id: crypto.randomUUID(), title: "Fixture build",
      settings: { total: 1, multipleChoice: 1, calculations: 0, mode: "study", focus: { kind: "all" } },
    });
    assert.equal((await getJson(api + "?view=chats", user)).available, false);
  }
}

try {
  const db = await worker.getD1Database("DB");
  for (const migration of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_").sort()) {
    const sql = await readFile(new URL("../drizzle/" + migration, import.meta.url), "utf8");
    await db.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)
      .map((part) => db.prepare(part)));
  }
  for (const [index, course] of courses.entries()) {
    const path = "/courses/" + course;
    const signIn = await request(path + "?view=review&attempt=test-attempt&question=test-question&focus=test-focus");
    assert.equal(signIn.status, 200);
    const body = await signIn.text();
    assert.match(body, /course-page focus-page/);
    assert.match(body, /focus-context/);
    assert.doesNotMatch(body, /aria-label="Course navigation"/);
    assert.doesNotMatch(body, /Course setup|course-files/);
    if (index < 2 || course === "pharmaceutical-care-i-health-module") continue;
    const { objectives, documents, exams, drills } = examData[index];
    if (course === "pharmaceutical-biotechnology") {
      const practice = ["V1", "V2", "V3", "V4", "V5"];
      const mocks = ["V6", "V7", "V8", "V9", "V10"];
      assert.deepEqual(new Set(Object.keys(exams)), new Set([...practice, ...mocks]));
      const objectiveIds = new Set(objectives.map(({ id }) => id));
      const mockObjectives = new Set(examData[index].finalScope.topics.flatMap(topic => topic.objectiveIds));
      for (const [version, questions] of Object.entries(exams)) {
        const mock = mocks.includes(version);
        assert.equal(questions.length, mock ? 30 : 50, version);
        const coverage = new Set(questions.flatMap((q) => q.objectiveIds));
        if (!mock) assert.equal(coverage.size, 9, version);
        assert.ok([...coverage].every((id) => objectiveIds.has(id) && (mock ? mockObjectives.has(id) : id.startsWith("NEW-"))), version);
        assert.equal(new Set(questions.map((q) => q.id)).size, questions.length, version);
        for (const q of questions) {
          assert.ok(q.rationale.trim() && q.sources.length, q.id);
          assert.ok(q.sources.every((source) => documents.some((doc) => doc.id === source.documentId && (source.page === null || doc.pages >= source.page))), q.id);
          assert.ok(q.sources.every((source) => source.quote === undefined || source.quote.trim().length > 0), q.id);
        }
      }
      assert.equal(drills.length, 57);
      const drillObjectives = new Set(drills.flatMap((q) => q.objectiveIds));
      assert.equal(drillObjectives.size, 19);
      for (const id of drillObjectives) {
        assert.ok(objectiveIds.has(id));
        assert.equal(drills.filter((q) => q.objectiveIds.length === 1 && q.objectiveIds[0] === id).length, 3, id);
      }
      for (const q of drills) {
        assert.ok(q.rationale.trim() && q.sources.length, q.id);
        assert.ok(q.sources.every((source) => documents.some((doc) => doc.id === source.documentId && (source.page === null || doc.pages >= source.page))), q.id);
        assert.ok(q.sources.every((source) => source.quote === undefined || source.quote.trim().length > 0), q.id);
      }
      const startDrill = (focus, status) => getJson("/api/finals/" + course, "drill-fixture", status,
        { action: "start", mode: "study", id: crypto.randomUUID(), focus });
      assert.ok(examData[index].finalScope.excludedObjectiveIds.includes("L26-LO1"));
      await startDrill("L26-LO1", 404);
      const focus = "L28-LO2";
      const drill = await startDrill(focus, 200);
      const eligible = [...mocks.flatMap(version => exams[version]), ...drills].filter(item =>
        !item.archived && item.objectiveIds.includes(focus) && item.objectiveIds.every(id => mockObjectives.has(id)));
      assert.equal(eligible.length, 7);
      assert.equal(drill.total, eligible.length);
      assert.deepEqual(drill.questions.map(({ id }) => id).sort(), eligible.map(({ id }) => id).sort());
      continue;
    }
    const covered = new Set(exams.V1.flatMap((q) => q.objectiveIds));
    const authoredObjectives = objectives.filter((objective) => covered.has(objective.id));
    if (course === "public-health-policy" || course === "principles-of-drug-action-ii")
      assert.equal(exams.V1.length, 50);
    else assert.equal(exams.V1.length, authoredObjectives.length, course);
    assert.equal(covered.size, authoredObjectives.length, course);
    for (const question of exams.V1) assert.ok(question.sources.some((source) =>
      documents.some((doc) => doc.id === source.documentId && (source.page === null || doc.pages >= source.page))), question.id);
    if (drills) {
      assert.equal(drills.length, course === "public-health-policy" ? 40
        : course === "principles-of-drug-action-ii" ? 96 : authoredObjectives.length * 2);
      const items = [...exams.V1, ...drills];
      assert.equal(new Set(items.map((q) => q.id)).size, items.length);
      assert.equal(new Set(items.map((q) => q.stem.toLowerCase().replace(/\s+/g, " ").trim())).size, items.length);
      for (const objective of authoredObjectives) {
        const items = drills.filter((item) => item.objectiveIds.length === 1 && item.objectiveIds[0] === objective.id);
        if (course === "principles-of-drug-action-ii") assert.ok(items.length >= 2, objective.id);
        else if (course !== "public-health-policy") assert.equal(items.length, 2, objective.id);
        for (const question of items) {
          assert.equal(new Set(question.options).size, 4);
          assert.match(question.answer, /^[ABCDE]$/);
          assert.ok(question.rationale.trim());
          assert.ok(question.sources.length && question.sources.every((source) =>
            documents.some((doc) => doc.id === source.documentId && (source.page === null || doc.pages >= source.page))), question.id);
        }
      }
      const first = objectives[0].id;
      const drill = await getJson("/api/finals/" + course, "drill-fixture", 200,
        { action: "start", mode: "study", id: crypto.randomUUID(), focus: first });
      assert.equal(drill.total,
        course === "public-health-policy" || course === "principles-of-drug-action-ii" ? 10 : 3);
      if (course === "public-health-policy" || course === "principles-of-drug-action-ii") {
        const sources = new Map([...Object.values(exams).flat(), ...drills].map((question) => [question.id, question]));
        assert.ok(drill.questions.every((question) => sources.get(question.id)?.objectiveIds.includes(first)),
          drill.questions.map(({ id }) => id + ":" + (sources.get(id)?.objectiveIds ?? []).join("+")).join(","));
      } else {
        assert.ok(drill.questions.some((question) => question.id === drills.find((item) => item.objectiveIds.includes(first)).id));
      }
    }
  }
  const offlineTutor = await request("/api/finals/pharmacokinetics", "offline-tutor", {
    action: "send", mode: "ask", text: "What does AUMC stand for?",
    chatId: crypto.randomUUID(), turnId: crypto.randomUUID(), runId: crypto.randomUUID(),
  });
  assert.equal(offlineTutor.status, 200);
  const tutorResult = JSON.parse((await offlineTutor.text()).trim().split("\n").at(-1)).chat.messages.at(-1);
  assert.equal(tutorResult.status, "unavailable");
  assert.ok(tutorResult.citations.some(({ text, source }) =>
    /area under the first moment curve/i.test(text) && source.documentId === "l3-slides"));

  const homepage = await request("/");
  assert.equal(homepage.status, 200);
  const homeText = await homepage.text();
  for (const course of courses.filter((id) => id !== "public-health-policy")) {
    assert.ok(homeText.includes('href="/courses/' + course + '"'));
  }
  assert.ok(!homeText.includes('href="/courses/public-health-policy"'));
  const pdaIndex = courses.indexOf("principles-of-drug-action-ii");
  const pdaFigure = Object.values(examData[pdaIndex].exams).flat()
    .flatMap((question) => question.figures ?? [])[0];
  assert.ok(pdaFigure);
  const figureResponse = await worker.dispatchFetch(origin +
    `/api/finals/principles-of-drug-action-ii/file/${pdaFigure.documentId}?figure=${encodeURIComponent(pdaFigure.id)}`,
  { redirect: "manual", headers: {
    "oai-authenticated-user-id": "figure-student",
    "oai-authenticated-user-email": "figure-student@sites.test",
  } });
  assert.equal(figureResponse.status, 307);
  assert.equal(figureResponse.headers.get("location"), pdaFigure.image);
  const doc = examData[0].documents[0];
  const pdfPath = "/api/finals/" + courses[0] + "/file/" + doc.id;
  const expectedEtag = `"${doc.sha256}"`;
  const expectedCache = "private, max-age=86400, immutable";
  const missingJson = await worker.dispatchFetch(origin + pdfPath);
  assert.equal(missingJson.status, 404);
  assert.match(missingJson.headers.get("Content-Type") ?? "", /application\/json/);
  assert.equal(missingJson.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await missingJson.json()).error, "This PDF isn’t available yet.");
  const missingConditional = await worker.dispatchFetch(origin + pdfPath, {
    headers: { "If-None-Match": expectedEtag },
  });
  assert.equal(missingConditional.status, 404);
  const missingHead = await worker.dispatchFetch(origin + pdfPath, { method: "HEAD" });
  assert.equal(missingHead.status, 404);
  assert.equal(await missingHead.text(), "");
  const missingHtml = await worker.dispatchFetch(origin + pdfPath, {
    headers: { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
  });
  assert.equal(missingHtml.status, 404);
  assert.equal(missingHtml.headers.get("Content-Type"), "text/html; charset=utf-8");
  assert.equal(missingHtml.headers.get("Cache-Control"), "private, no-store");
  assert.match(missingHtml.headers.get("Vary") ?? "", /\bAccept\b/i);
  const missingHtmlBody = await missingHtml.text();
  assert.ok(missingHtmlBody.includes(`/courses/${courses[0]}?view=materials`));
  const unknownCourseHtml = await worker.dispatchFetch(origin + "/api/finals/unknown-course/file/missing-doc", {
    headers: { Accept: "text/html" },
  });
  assert.equal(unknownCourseHtml.status, 404);
  assert.equal(unknownCourseHtml.headers.get("Content-Type"), "text/html; charset=utf-8");
  assert.ok((await unknownCourseHtml.text()).includes('href="/"'));

  const bytes = new TextEncoder().encode("%PDF-1.7\nfixture only");
  const bucket = await worker.getR2Bucket("BUCKET");
  await bucket.put("finals/" + courses[0] + "/" + doc.id + "/" + doc.sha256 + ".pdf", bytes);
  const pdf = await request(pdfPath);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("Content-Type"), "application/pdf");
  assert.equal(pdf.headers.get("Cache-Control"), expectedCache);
  assert.equal(pdf.headers.get("ETag"), expectedEtag);
  assert.equal(pdf.headers.get("Accept-Ranges"), "bytes");
  if (pdf.headers.get("Content-Length") !== null) {
    assert.equal(pdf.headers.get("Content-Length"), String(bytes.byteLength));
  }
  assert.equal(pdf.headers.get("X-Content-Type-Options"), "nosniff");
  assert.deepEqual(new Uint8Array(await pdf.arrayBuffer()), bytes);

  const notModified = await worker.dispatchFetch(origin + pdfPath, {
    headers: { "If-None-Match": expectedEtag },
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get("ETag"), expectedEtag);
  assert.equal(notModified.headers.get("Cache-Control"), expectedCache);
  assert.equal(await notModified.text(), "");

  const weakNotModified = await worker.dispatchFetch(origin + pdfPath, {
    headers: { "If-None-Match": `"other", W/${expectedEtag}` },
  });
  assert.equal(weakNotModified.status, 304);

  const headPdfResponse = await worker.dispatchFetch(origin + pdfPath, { method: "HEAD" });
  assert.equal(headPdfResponse.status, 200);
  assert.equal(headPdfResponse.headers.get("Content-Type"), "application/pdf");
  assert.equal(headPdfResponse.headers.get("Accept-Ranges"), "bytes");
  assert.equal(headPdfResponse.headers.get("Content-Length"), String(bytes.byteLength));
  assert.equal(headPdfResponse.headers.get("ETag"), expectedEtag);
  assert.equal(headPdfResponse.headers.get("Cache-Control"), expectedCache);
  assert.match(headPdfResponse.headers.get("Content-Disposition") ?? "", /^inline; filename\*=UTF-8''/);
  assert.equal(headPdfResponse.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(await headPdfResponse.text(), "");

  const headNotModified = await worker.dispatchFetch(origin + pdfPath, {
    method: "HEAD",
    headers: { "If-None-Match": expectedEtag },
  });
  assert.equal(headNotModified.status, 304);
  assert.equal(headNotModified.headers.get("ETag"), expectedEtag);
  assert.equal(headNotModified.headers.get("Cache-Control"), expectedCache);
  assert.equal(await headNotModified.text(), "");

  const partialPdf = await worker.dispatchFetch(origin + pdfPath, {
    headers: { Range: "bytes=0-7" },
  });
  assert.equal(partialPdf.status, 206);
  assert.equal(partialPdf.headers.get("Content-Range"), `bytes 0-7/${bytes.byteLength}`);
  if (partialPdf.headers.get("Content-Length") !== null) {
    assert.equal(partialPdf.headers.get("Content-Length"), "8");
  }
  assert.equal(partialPdf.headers.get("Cache-Control"), expectedCache);
  assert.equal(partialPdf.headers.get("ETag"), expectedEtag);
  assert.deepEqual(new Uint8Array(await partialPdf.arrayBuffer()), bytes.slice(0, 8));

  for (const invalidRange of ["bytes=-", "bytes=-0"]) {
    const invalidRangeResponse = await worker.dispatchFetch(origin + pdfPath, {
      headers: { Range: invalidRange },
    });
    assert.equal(invalidRangeResponse.status, 416, invalidRange);
    assert.equal(invalidRangeResponse.headers.get("Content-Range"), `bytes */${bytes.byteLength}`);
  }
  const audit = "/api/finals-admin?view=verify-files&course=" + courses[0] + "&file=" + doc.id;
  await getJson(audit, null, 401);
  await getJson(audit, "student-0", 403);
  assert.deepEqual(await getJson(audit, owner), { files: [{ id: doc.id, verified: false }] });
  await getJson("/api/finals-admin", owner, 404);
  await getJson("/api/finals-admin?course=" + courses[0], "student-0", 404, { action: "probe" });
  for (let offset = 0; offset < 100; offset += 25) {
    await Promise.all(Array.from({ length: 25 }, (_, index) => exerciseStudent(offset + index)));
  }
  // A guest should only receive the selected bank. Check both the initial
  // document and the focus view, including revisions after a correction.
  const health = "pharmaceutical-care-i-health-module";
  await getJson("/api/finals/" + health + "/guest-bank?version=V1", null, 503);
  const healthData = examData[courses.indexOf(health)];
  const healthExamIds = new Set(Object.values(healthData.exams).flat().map(q => q.id));
  const healthDrillOnly = await getJson("/api/finals/" + health + "/guest-bank", null, 200, { focus: "mixed" });
  assert.ok(healthDrillOnly.questions.length > 0 && healthDrillOnly.questions.length <= 10);
  assert.ok(healthDrillOnly.questions.every(q => !healthExamIds.has(q.id)));
  for (const file of healthData.documents.filter(d => ["exam", "exam-key"].includes(d.kind))) {
    await bucket.put("finals/" + health + "/" + file.id + "/" + file.sha256 + ".pdf", bytes);
  }
  for (const [index, course] of courses.entries()) {
    const { exams, drills } = examData[index];
    const url = "/api/finals/" + course + "/guest-bank";
    const picker = await (await request("/courses/" + course)).text();
    const focus = await (await request("/courses/" + course + "?attempt=test")).text();
    for (const html of [picker, focus]) {
      assert.ok(Buffer.byteLength(html) < 150000, course + " embedded excess data");
      assert.ok(!html.includes(exams.V1[0].id));
    }
    for (const [version, questions] of Object.entries(exams)) {
      const response = await request(url + "?version=" + version);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      const bank = await response.json();
      assert.equal(bank.version, version);
      assert.equal(bank.revision, createHash("sha256").update(JSON.stringify(bank.questions)).digest("hex"));
      assert.ok(picker.includes(bank.revision) && focus.includes(bank.revision));
      assert.deepEqual(bank.questions.map(q => q.id), questions.map(q => q.id));
      assert.ok(bank.questions.every(q => q.rationale && !q.figures?.some(f => f.image)));
    }
    const allowedIds = new Set([
      ...Object.values(exams).slice(exams.V6 ? 5 : 0).flat(),
      ...(drills ?? []).filter(q => !q.archived),
    ].map(q => q.id));
    const pool = await getJson(url + "?pool=drills");
    assert.ok(pool.questions.length > 0 && pool.questions.length <= 10, course + " GET pool cap");
    assert.ok(pool.questions.every(q => allowedIds.has(q.id) && q.rationale && !q.figures?.some(f => f.image)));
    const postResponse = await request(url, null, { focus: "mixed", missedIds: [], reviewedIds: [] });
    assert.equal(postResponse.status, 200);
    assert.equal(postResponse.headers.get("Cache-Control"), "private, no-store");
    const postPool = await postResponse.json();
    assert.ok(postPool.questions.length > 0 && postPool.questions.length <= 10, course + " POST drill cap");
    assert.ok(postPool.questions.every(q => allowedIds.has(q.id) && q.rationale && !q.figures?.some(f => f.image)));
    assert.equal(new Set(postPool.questions.map(q => q.stem.toLowerCase().replace(/\s+/g, " ").trim())).size, postPool.questions.length);
  }
  const pk = "/api/finals/pharmacokinetics/guest-bank";
  for (const query of ["", "?version=invalid", "?version=constructor", "?version=V1&pool=drills"])
    await getJson(pk + query, null, 404);
  const pkData = examData[courses.indexOf("pharmacokinetics")];
  const pkFeatured = Object.values(pkData.exams).slice(pkData.exams.V6 ? 5 : 0).flat();
  const pkTarget = pkFeatured[0];
  const pkObjectiveId = pkTarget.objectiveIds[0];
  const pkTopic = pkData.objectives.find(o => o.id === pkObjectiveId).topic;
  const pkByObj = await getJson(pk, null, 200, { focus: pkObjectiveId, missedIds: [pkTarget.id], reviewedIds: [] });
  assert.ok(pkByObj.questions.length > 0 && pkByObj.questions.length <= 10);
  assert.equal(pkByObj.questions[0].id, pkTarget.id, "missed question is prioritized first");
  assert.ok(pkByObj.questions.every(q => q.objectiveIds.includes(pkObjectiveId)));
  const pkTopicObjIds = new Set(pkData.objectives.filter(o => o.topic === pkTopic).map(o => o.id));
  const pkByTopic = await getJson(pk, null, 200, { focus: pkTopic });
  assert.ok(pkByTopic.questions.length > 0 && pkByTopic.questions.length <= 10);
  assert.ok(pkByTopic.questions.every(q => q.objectiveIds.some(id => pkTopicObjIds.has(id))));
  await getJson(pk, null, 400, { focus: "not-a-real-topic" });
  await getJson(pk, null, 400, { focus: "mixed", extra: true });
  await getJson(pk, null, 413, { focus: "mixed", missedIds: Array.from({ length: 1000 }, (_, i) => "q-".padEnd(70, String(i))) });
  const nonJson = await worker.dispatchFetch(origin + pk, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
  assert.equal(nonJson.status, 415);
  const original = await getJson(pk + "?version=V1");
  const correct = async (subject, rationale, questionId = original.questions[0].id) => db.prepare(`INSERT INTO finals_question_corrections
    (id, course, subject, question_id, previous_revision, prior, revision, proofs, created_at)
    VALUES (?, 'pharmacokinetics', ?, ?, 'original', '{}', ?, '[]', 1)`)
    .bind(crypto.randomUUID(), subject, questionId, JSON.stringify({ answer: "A", rationale, sources: [] })).run();
  await correct("student-0", "Personal correction");
  assert.equal((await getJson(pk + "?version=V1", "student-0")).revision, original.revision);
  await correct("", "Public correction");
  const updated = await getJson(pk + "?version=V1");
  assert.notEqual(updated.revision, original.revision);
  assert.equal(updated.questions[0].rationale, "Public correction");
  assert.ok((await (await request("/courses/pharmacokinetics")).text()).includes(updated.revision));
  await correct("student-0", "Personal drill correction", pkTarget.id);
  const personalDrill = await getJson(pk, "student-0", 200, { focus: pkObjectiveId, missedIds: [pkTarget.id] });
  assert.notEqual(personalDrill.questions[0].rationale, "Personal drill correction");
  await correct("", "Public drill correction", pkTarget.id);
  const publicDrill = await getJson(pk, null, 200, { focus: pkObjectiveId, missedIds: [pkTarget.id] });
  assert.equal(publicDrill.questions[0].id, pkTarget.id);
  assert.equal(publicDrill.questions[0].rationale, "Public drill correction");
  console.log("Verified guest payload budgets, version fingerprints, drill pools and public corrections.");
  console.log("Launch fallback verified across six courses and 100 identities with 25 concurrent students.");
} finally {
  await worker.dispose();
}
