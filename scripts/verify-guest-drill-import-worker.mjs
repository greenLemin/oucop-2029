import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { createGuestStudyFixture } from "./fixture-guest-import.mjs";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const fixture = await createGuestStudyFixture();
const database = fixture.database;
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["BUCKET"],
  bindings: fixture.bindings,
  outboundService: fixture.outboundService,
});
try {
  const courseData = JSON.parse(
    await readFile(
      new URL("../data/pharmacokinetics.json", import.meta.url),
      "utf8",
    ),
  );
  const templateData = JSON.parse(
    await readFile(
      new URL("../data/calculation-templates.json", import.meta.url),
      "utf8",
    ),
  );
  const catalogQuestion = courseData.exams.V6.find((q) => q.answer);
  const now = Date.now();
  const headers = (user) => ({ Cookie: "oucop_access=" + user + "-token" });
  const request = (body, user = "alice") =>
    worker.dispatchFetch("http://localhost/api/guest/import-drill", {
      method: "POST",
      headers: {
        ...(user ? headers(user) : {}),
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify(body),
    });
  const guestAttemptId = async (userId, sourceId) => {
    const digest = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`${userId}\0guest-attempt-v1\0${sourceId}`),
      ),
    );
    digest[6] = (digest[6] & 0x0f) | 0x50;
    digest[8] = (digest[8] & 0x3f) | 0x80;
    const hex = [...digest.subarray(0, 16)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  const catalogState = (record, questions) => ({
    questionIds: questions.map(({ id }) => id),
    answers: record.answers,
    flags: [...record.flags],
    checked: [...record.checked],
    cursor: record.cursor,
    requiredFields: Object.fromEntries(
      questions.map(({ id, fields }) => [
        id,
        fields?.map(({ id: field }) => field) ?? [],
      ]),
    ),
  });
  const catalogRecord = {
    id: crypto.randomUUID(),
    course: "pharmacokinetics",
    kind: "catalog",
    title: "Quick drill",
    mode: "study",
    createdAt: now - 1000,
    updatedAt: now - 100,
    deadline: null,
    submittedAt: now - 100,
    questionIds: [catalogQuestion.id],
    answers: { [catalogQuestion.id]: catalogQuestion.answer },
    flags: [catalogQuestion.id],
    checked: [catalogQuestion.id],
    cursor: 0,
  };
  const aliceCatalogId = await guestAttemptId("alice", catalogRecord.id);
  const bobCatalogId = await guestAttemptId("bob", catalogRecord.id);
  const payload = { version: 1, records: [catalogRecord] };
  assert.equal((await request(payload, null)).status, 401);
  const imported = await request(payload);
  assert.equal(imported.status, 200, await imported.clone().text());
  assert.deepEqual((await imported.json()).acknowledgedIds, [catalogRecord.id]);
  const importedAttempt = await worker.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics?view=attempt&id=" +
      aliceCatalogId,
    { headers: headers("alice") },
  );
  assert.equal(importedAttempt.status, 200);
  const attempt = await importedAttempt.json();
  assert.equal(attempt.score, 1);
  assert.ok(attempt.feedback[catalogQuestion.id].correct);
  assert.deepEqual((await (await request(payload)).json()).acknowledgedIds, [
    catalogRecord.id,
  ]);
  assert.equal(
    (
      await request({
        version: 1,
        records: [
          {
            ...catalogRecord,
            id: crypto.randomUUID(),
            questionIds: ["not-a-catalog-question"],
          },
        ],
      })
    ).status,
    422,
  );

  const template = templateData.find(
    ({ id, courseId }) =>
      id === "vancomycin-continuous-auc" && courseId === "pharmacokinetics",
  );
  const calculationId = "custom-" + crypto.randomUUID();
  const calculationRecord = {
    id: crypto.randomUUID(),
    course: "pharmacokinetics",
    kind: "calculation",
    title: "Calculation drill",
    mode: "study",
    createdAt: now - 1000,
    updatedAt: now - 100,
    deadline: null,
    submittedAt: now - 100,
    calculations: [
      {
        id: calculationId,
        templateId: template.id,
        inputs: { steadyConc: 16 },
        objectiveIds: template.objectiveIds,
      },
    ],
    answers: { [calculationId]: { result: "wrong answer" } },
    flags: [],
    checked: [calculationId],
    cursor: 0,
  };
  const aliceCalcId = await guestAttemptId("alice", calculationRecord.id);
  const calcResponse = await request({
    version: 1,
    records: [calculationRecord],
  });
  assert.equal(calcResponse.status, 200, await calcResponse.clone().text());
  assert.deepEqual((await calcResponse.json()).acknowledgedIds, [
    calculationRecord.id,
  ]);
  const calcAttempt = await (
    await worker.dispatchFetch(
      "http://localhost/api/finals/pharmacokinetics?view=attempt&id=" +
        aliceCalcId,
      { headers: headers("alice") },
    )
  ).json();
  assert.equal(
    calcAttempt.score,
    0,
    "server regrades calculation response from reconstructed template",
  );
  assert.equal(
    calcAttempt.feedback[calculationId].fieldResults[0].expected,
    "384.0",
  );
  assert.equal(
    (
      await request({
        version: 1,
        records: [
          {
            ...calculationRecord,
            id: crypto.randomUUID(),
            calculations: [
              {
                ...calculationRecord.calculations[0],
                inputs: { steadyConc: 16.1 },
              },
            ],
          },
        ],
      })
    ).status,
    422,
  );
  const mixed = {
    ...catalogRecord,
    id: crypto.randomUUID(),
    kind: "review",
    title: "Review drill",
    flags: [],
    reviewSources: [catalogRecord.id, calculationRecord.id],
    questionIds: [catalogQuestion.id, calculationId],
  };
  const aliceMixedId = await guestAttemptId("alice", mixed.id);
  const bobMixedId = await guestAttemptId("bob", mixed.id);
  const mixedPayload = { version: 1, records: [mixed] };
  for (let pass = 0; pass < 2; pass++) {
    const response = await request(mixedPayload);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).acknowledgedIds, [mixed.id]);
  }
  const mixedResult = await (
    await worker.dispatchFetch(
      "http://localhost/api/finals/pharmacokinetics?view=attempt&id=" +
        aliceMixedId,
      { headers: headers("alice") },
    )
  ).json();
  assert.equal(mixedResult.total, 2);
  assert.equal(mixedResult.score, 1);
  assert.equal(
    mixedResult.feedback[calculationId].fieldResults[0].expected,
    "384.0",
  );
  assert.equal((await request(mixedPayload, "bob")).status, 404);
  assert.equal(
    (
      await request({
        version: 1,
        records: [
          {
            ...mixed,
            id: crypto.randomUUID(),
            reviewSources: [calculationRecord.id, catalogRecord.id],
          },
        ],
      })
    ).status,
    422,
  );

  // Second user on shared browser imports the same catalog, calculation, and review drill UUIDs without collision.
  const bobCatalog = await request(payload, "bob");
  assert.equal(bobCatalog.status, 200, await bobCatalog.clone().text());
  assert.deepEqual((await bobCatalog.json()).acknowledgedIds, [
    catalogRecord.id,
  ]);
  assert.equal(
    (
      await worker.dispatchFetch(
        "http://localhost/api/finals/pharmacokinetics?view=attempt&id=" +
          aliceCatalogId,
        { headers: headers("bob") },
      )
    ).status,
    404,
  );
  const bobCatalogAttempt = await (
    await worker.dispatchFetch(
      "http://localhost/api/finals/pharmacokinetics?view=attempt&id=" +
        bobCatalogId,
      { headers: headers("bob") },
    )
  ).json();
  assert.equal(bobCatalogAttempt.score, 1);
  const bobCalc = await request(
    { version: 1, records: [calculationRecord] },
    "bob",
  );
  assert.equal(bobCalc.status, 200);
  assert.deepEqual((await bobCalc.json()).acknowledgedIds, [
    calculationRecord.id,
  ]);
  const bobMixed = await request(mixedPayload, "bob");
  assert.equal(bobMixed.status, 200, await bobMixed.clone().text());
  assert.deepEqual((await bobMixed.json()).acknowledgedIds, [mixed.id]);
  const bobMixedAttempt = await (
    await worker.dispatchFetch(
      "http://localhost/api/finals/pharmacokinetics?view=attempt&id=" +
        bobMixedId,
      { headers: headers("bob") },
    )
  ).json();
  assert.equal(bobMixedAttempt.total, 2);
  assert.equal(bobMixedAttempt.score, 1);

  // Legacy / direct account attempt fallback in reviewSources resolution.
  const directId = crypto.randomUUID();
  const directState = {
    questionIds: [catalogQuestion.id],
    answers: { [catalogQuestion.id]: catalogQuestion.answer },
    flags: [],
    checked: [],
    cursor: 0,
    requiredFields: { [catalogQuestion.id]: [] },
  };
  await database
    .prepare(
      `INSERT INTO finals_attempts
    (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
    VALUES (?,'alice','pharmacokinetics',NULL,NULL,'Direct drill','study',?,?,NULL,?,1,0,?,1)`,
    )
    .bind(
      directId,
      now - 2000,
      now - 1500,
      now - 1500,
      JSON.stringify(directState),
    )
    .run();
  const legacyReview = {
    ...catalogRecord,
    id: crypto.randomUUID(),
    kind: "review",
    title: "Legacy review drill",
    flags: [],
    reviewSources: [directId],
    questionIds: [catalogQuestion.id],
  };
  const legacyReviewRes = await request(
    { version: 1, records: [legacyReview] },
    "alice",
  );
  assert.equal(
    legacyReviewRes.status,
    200,
    await legacyReviewRes.clone().text(),
  );
  assert.deepEqual((await legacyReviewRes.json()).acknowledgedIds, [
    legacyReview.id,
  ]);

  // Legacy raw-ID guest drill row (interrupted pre-rollout import) is migrated and repaired, not duplicated.
  const legacyDrillRecord = {
    ...catalogRecord,
    id: crypto.randomUUID(),
    title: "Legacy interrupted drill",
    createdAt: now - 3000,
    updatedAt: now - 2500,
    submittedAt: now - 2500,
    answers: { [catalogQuestion.id]: catalogQuestion.answer },
  };
  const legacyDrillTarget = await guestAttemptId("alice", legacyDrillRecord.id);
  await database
    .prepare(
      `INSERT INTO finals_attempts
    (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
    VALUES (?,'alice','pharmacokinetics',NULL,NULL,?,'study',?,?,NULL,?,0,0,?,2)`,
    )
    .bind(
      legacyDrillRecord.id,
      legacyDrillRecord.title,
      legacyDrillRecord.createdAt,
      legacyDrillRecord.updatedAt,
      legacyDrillRecord.submittedAt,
      JSON.stringify(catalogState(legacyDrillRecord, [catalogQuestion])),
    )
    .run();
  const legacyDrillRes = await request(
    { version: 1, records: [legacyDrillRecord] },
    "alice",
  );
  assert.equal(legacyDrillRes.status, 200, await legacyDrillRes.clone().text());
  assert.deepEqual((await legacyDrillRes.json()).acknowledgedIds, [
    legacyDrillRecord.id,
  ]);
  const legacyDrillRows = await database
    .prepare(
      `SELECT id,user_id,score,review_synced FROM finals_attempts
    WHERE user_id='alice' AND course='pharmacokinetics' AND id IN (?,?)`,
    )
    .bind(legacyDrillRecord.id, legacyDrillTarget)
    .all();
  assert.equal(
    legacyDrillRows.results.length,
    1,
    "legacy raw drill row must migrate without a derived duplicate",
  );
  assert.equal(legacyDrillRows.results[0].id, legacyDrillTarget);
  assert.equal(
    legacyDrillRows.results[0].score,
    1,
    "legacy raw drill score must be repaired atomically",
  );
  assert.equal(
    legacyDrillRows.results[0].review_synced,
    1,
    "legacy raw drill pending review must sync",
  );

  // Already-synced legacy raw drill row keeps review_synced=1, repairs stale score, and migrates review_state references.
  const legacySyncedQuestion = courseData.exams.V6.find(
    (q) => q.answer && !q.fields?.length && q.id !== catalogQuestion.id,
  );
  const legacySyncedRecord = {
    ...catalogRecord,
    id: crypto.randomUUID(),
    title: "Legacy synced drill",
    questionIds: [legacySyncedQuestion.id],
    answers: { [legacySyncedQuestion.id]: legacySyncedQuestion.answer },
    flags: [],
    checked: [legacySyncedQuestion.id],
    createdAt: now - 4000,
    updatedAt: now - 3500,
    submittedAt: now - 3500,
  };
  const legacySyncedTarget = await guestAttemptId(
    "alice",
    legacySyncedRecord.id,
  );
  await database
    .prepare(
      `INSERT INTO finals_attempts
    (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
    VALUES (?,'alice','pharmacokinetics',NULL,NULL,?,'study',?,?,NULL,?,0,0,?,1)`,
    )
    .bind(
      legacySyncedRecord.id,
      legacySyncedRecord.title,
      legacySyncedRecord.createdAt,
      legacySyncedRecord.updatedAt,
      legacySyncedRecord.submittedAt,
      JSON.stringify(catalogState(legacySyncedRecord, [legacySyncedQuestion])),
    )
    .run();
  await database
    .prepare(
      `INSERT OR REPLACE INTO finals_review_state
    (user_id,course,question_id,attempt_id,flagged,missed,last_submission_at,last_submission_id)
    VALUES ('alice','pharmacokinetics',?,?,0,0,?,?)`,
    )
    .bind(
      legacySyncedQuestion.id,
      legacySyncedRecord.id,
      legacySyncedRecord.submittedAt,
      legacySyncedRecord.id,
    )
    .run();
  const legacySyncedRes = await request(
    { version: 1, records: [legacySyncedRecord] },
    "alice",
  );
  assert.equal(
    legacySyncedRes.status,
    200,
    await legacySyncedRes.clone().text(),
  );
  assert.deepEqual((await legacySyncedRes.json()).acknowledgedIds, [
    legacySyncedRecord.id,
  ]);
  const legacySyncedRow = await database
    .prepare(`SELECT id,score,review_synced FROM finals_attempts WHERE id=?`)
    .bind(legacySyncedTarget)
    .first();
  assert.equal(legacySyncedRow.score, 1);
  assert.equal(legacySyncedRow.review_synced, 1);
  assert.equal(
    await database
      .prepare(`SELECT id FROM finals_attempts WHERE id=?`)
      .bind(legacySyncedRecord.id)
      .first(),
    null,
  );
  const legacySyncedState = await database
    .prepare(
      `SELECT attempt_id,last_submission_id FROM finals_review_state
    WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?`,
    )
    .bind(legacySyncedQuestion.id)
    .first();
  assert.equal(legacySyncedState.attempt_id, legacySyncedTarget);
  assert.equal(legacySyncedState.last_submission_id, legacySyncedTarget);

  // Another user's raw-ID row is never treated as the importer's legacy row or overwritten.
  const ownedQuestion = courseData.exams.V6.find(
    (q) =>
      q.answer &&
      !q.fields?.length &&
      q.id !== catalogQuestion.id &&
      q.id !== legacySyncedQuestion.id,
  );
  const ownedRecord = {
    ...catalogRecord,
    id: crypto.randomUUID(),
    title: "Owned legacy drill",
    questionIds: [ownedQuestion.id],
    answers: { [ownedQuestion.id]: ownedQuestion.answer },
    flags: [],
    checked: [],
    cursor: 0,
    createdAt: now - 5000,
    updatedAt: now - 4500,
    submittedAt: now - 4500,
  };
  await database
    .prepare(
      `INSERT INTO finals_attempts
    (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
    VALUES (?,'bob','pharmacokinetics',NULL,NULL,?,'study',?,?,NULL,?,0,0,?,1)`,
    )
    .bind(
      ownedRecord.id,
      ownedRecord.title,
      ownedRecord.createdAt,
      ownedRecord.updatedAt,
      ownedRecord.submittedAt,
      JSON.stringify(catalogState(ownedRecord, [ownedQuestion])),
    )
    .run();
  const ownedTarget = await guestAttemptId("alice", ownedRecord.id);
  const ownedRes = await request(
    { version: 1, records: [ownedRecord] },
    "alice",
  );
  assert.equal(ownedRes.status, 200, await ownedRes.clone().text());
  assert.deepEqual((await ownedRes.json()).acknowledgedIds, [ownedRecord.id]);
  assert.ok(
    await database
      .prepare(`SELECT id FROM finals_attempts WHERE id=? AND user_id='bob'`)
      .bind(ownedRecord.id)
      .first(),
    "other user legacy row must remain untouched",
  );
  assert.equal(
    (
      await database
        .prepare(`SELECT user_id,score FROM finals_attempts WHERE id=?`)
        .bind(ownedTarget)
        .first()
    ).user_id,
    "alice",
  );

  // Mismatched legacy raw-ID drill row is a conflict: no derived duplicate, no acknowledgement, raw row intact.
  const usedDrillQuestions = new Set([
    catalogQuestion.id,
    legacySyncedQuestion.id,
    ownedQuestion.id,
  ]);
  const mismatchQuestion = courseData.exams.V6.find(
    (q) => q.answer && !q.fields?.length && !usedDrillQuestions.has(q.id),
  );
  usedDrillQuestions.add(mismatchQuestion.id);
  const raceQuestion = courseData.exams.V6.find(
    (q) => q.answer && !q.fields?.length && !usedDrillQuestions.has(q.id),
  );
  usedDrillQuestions.add(raceQuestion.id);
  const mismatchRecord = {
    ...catalogRecord,
    id: crypto.randomUUID(),
    title: "Mismatched legacy drill",
    questionIds: [mismatchQuestion.id],
    answers: { [mismatchQuestion.id]: mismatchQuestion.answer },
    flags: [],
    checked: [mismatchQuestion.id],
    cursor: 0,
    createdAt: now - 6000,
    updatedAt: now - 5200,
    submittedAt: now - 5200,
  };
  const mismatchRawState = {
    ...catalogState(mismatchRecord, [mismatchQuestion]),
    answers: {
      [mismatchQuestion.id]: mismatchQuestion.answer === "A" ? "B" : "A",
    },
  };
  const mismatchTarget = await guestAttemptId("alice", mismatchRecord.id);
  await database
    .prepare(
      `INSERT INTO finals_attempts
    (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
    VALUES (?,'alice','pharmacokinetics',NULL,NULL,?,'study',?,?,NULL,?,0,2,?,1)`,
    )
    .bind(
      mismatchRecord.id,
      mismatchRecord.title,
      mismatchRecord.createdAt,
      mismatchRecord.updatedAt,
      mismatchRecord.submittedAt,
      JSON.stringify(mismatchRawState),
    )
    .run();
  const mismatchRes = await request(
    { version: 1, records: [mismatchRecord] },
    "alice",
  );
  assert.equal(mismatchRes.status, 200, await mismatchRes.clone().text());
  assert.deepEqual((await mismatchRes.json()).acknowledgedIds, []);
  const mismatchRows = await database
    .prepare(
      `SELECT id,revision,score,review_synced,state FROM finals_attempts
    WHERE user_id='alice' AND course='pharmacokinetics' AND id IN (?,?)`,
    )
    .bind(mismatchRecord.id, mismatchTarget)
    .all();
  assert.equal(
    mismatchRows.results.length,
    1,
    "mismatched legacy raw drill must not create a derived duplicate",
  );
  assert.equal(mismatchRows.results[0].id, mismatchRecord.id);
  assert.equal(mismatchRows.results[0].revision, 2);
  assert.equal(mismatchRows.results[0].score, 0);
  assert.equal(mismatchRows.results[0].review_synced, 1);
  assert.equal(mismatchRows.results[0].state, JSON.stringify(mismatchRawState));

  // Concurrent finalize/save during legacy drill migration: guarded update skips and preserves the live raw row.
  const raceRecord = {
    ...catalogRecord,
    id: crypto.randomUUID(),
    title: "Raced legacy drill",
    questionIds: [raceQuestion.id],
    answers: { [raceQuestion.id]: raceQuestion.answer },
    flags: [],
    checked: [raceQuestion.id],
    cursor: 0,
    createdAt: now - 9000,
    updatedAt: now - 8000,
    submittedAt: now - 8000,
  };
  const raceRawState = catalogState(raceRecord, [raceQuestion]);
  const raceTarget = await guestAttemptId("alice", raceRecord.id);
  await database
    .prepare(
      `INSERT INTO finals_attempts
    (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
    VALUES (?,'alice','pharmacokinetics',NULL,NULL,?,'study',?,?,NULL,?,0,2,?,2)`,
    )
    .bind(
      raceRecord.id,
      raceRecord.title,
      raceRecord.createdAt,
      raceRecord.updatedAt,
      raceRecord.submittedAt,
      JSON.stringify(raceRawState),
    )
    .run();
  await database
    .prepare(
      `INSERT OR REPLACE INTO finals_review_state
    (user_id,course,question_id,attempt_id,flagged,missed,last_submission_at,last_submission_id)
    VALUES ('alice','pharmacokinetics',?,?,0,0,?,?)`,
    )
    .bind(raceQuestion.id, raceRecord.id, raceRecord.submittedAt, raceRecord.id)
    .run();
  const liveSubmitted = now - 7000;
  const liveState = {
    ...raceRawState,
    answers: { [raceQuestion.id]: raceQuestion.answer === "A" ? "B" : "A" },
  };
  let raceHookRan = false;
  fixture.setBeforeStudyBatch((statements) => {
    if (
      !raceHookRan &&
      statements.some(
        ({ query }) =>
          query.includes("UPDATE finals_attempts") && query.includes("SET id="),
      )
    ) {
      raceHookRan = true;
      fixture.sqlite
        .prepare(
          `UPDATE finals_attempts SET revision=revision+1,submitted_at=?,updated_at=?,score=?,state=?,review_synced=2
        WHERE id=? AND user_id='alice'`,
        )
        .run(
          liveSubmitted,
          liveSubmitted,
          0,
          JSON.stringify(liveState),
          raceRecord.id,
        );
    }
  });
  const raceRes = await request({ version: 1, records: [raceRecord] }, "alice");
  fixture.setBeforeStudyBatch(null);
  assert.equal(
    raceHookRan,
    true,
    "race hook must intercept the legacy drill migration batch",
  );
  assert.equal(raceRes.status, 200, await raceRes.clone().text());
  assert.deepEqual((await raceRes.json()).acknowledgedIds, []);
  const raceRows = await database
    .prepare(
      `SELECT id,revision,submitted_at,updated_at,score,review_synced,state FROM finals_attempts
    WHERE user_id='alice' AND course='pharmacokinetics' AND id IN (?,?)`,
    )
    .bind(raceRecord.id, raceTarget)
    .all();
  assert.equal(
    raceRows.results.length,
    1,
    "raced legacy drill must not create a derived duplicate",
  );
  assert.equal(raceRows.results[0].id, raceRecord.id);
  assert.equal(
    raceRows.results[0].revision,
    3,
    "concurrent drill revision must not be overwritten",
  );
  assert.equal(raceRows.results[0].submitted_at, liveSubmitted);
  assert.equal(raceRows.results[0].updated_at, liveSubmitted);
  assert.equal(raceRows.results[0].score, 0);
  assert.equal(raceRows.results[0].review_synced, 2);
  assert.equal(raceRows.results[0].state, JSON.stringify(liveState));
  assert.equal(
    await database
      .prepare(`SELECT id FROM finals_attempts WHERE id=?`)
      .bind(raceTarget)
      .first(),
    null,
  );
  const raceReview = await database
    .prepare(
      `SELECT attempt_id,last_submission_id FROM finals_review_state
    WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?`,
    )
    .bind(raceQuestion.id)
    .first();
  assert.equal(
    raceReview.attempt_id,
    raceRecord.id,
    "review_state must stay on raw drill ID when migration is skipped",
  );
  assert.equal(raceReview.last_submission_id, raceRecord.id);

  // Guest due-drill parity through import mapping: explicit marker and legacy title.
  const day = 86_400_000;
  const [dueCorrectQuestion, dueWrongQuestion] = courseData.exams.V6.filter(
    (q) => q.answer,
  );
  const wrongChoice = (q) => (q.answer === "A" ? "B" : "A");
  const dueUser = "carol";
  const dueT0 = now - 3 * day,
    dueT1 = now - 2 * day,
    dueT2 = now - day;
  const dueSource = {
    id: crypto.randomUUID(),
    course: "pharmacokinetics",
    kind: "catalog",
    title: "Quick drill",
    mode: "study",
    createdAt: dueT0 - 1000,
    updatedAt: dueT0,
    deadline: null,
    submittedAt: dueT0,
    questionIds: [dueCorrectQuestion.id, dueWrongQuestion.id],
    answers: {
      [dueCorrectQuestion.id]: dueCorrectQuestion.answer,
      [dueWrongQuestion.id]: dueWrongQuestion.answer,
    },
    flags: [dueCorrectQuestion.id],
    checked: [dueCorrectQuestion.id, dueWrongQuestion.id],
    cursor: 0,
  };
  const dueSourceResponse = await request(
    { version: 1, records: [dueSource] },
    dueUser,
  );
  assert.equal(
    dueSourceResponse.status,
    200,
    await dueSourceResponse.clone().text(),
  );
  const dueCorrectRecord = {
    id: crypto.randomUUID(),
    course: "pharmacokinetics",
    kind: "review",
    title: "Review drill",
    dueDrill: true,
    mode: "study",
    createdAt: dueT1 - 1000,
    updatedAt: dueT1,
    deadline: null,
    submittedAt: dueT1,
    questionIds: [dueCorrectQuestion.id],
    reviewSources: [dueSource.id],
    answers: { [dueCorrectQuestion.id]: dueCorrectQuestion.answer },
    flags: [],
    checked: [dueCorrectQuestion.id],
    cursor: 0,
  };
  const dueCorrectResponse = await request(
    { version: 1, records: [dueCorrectRecord] },
    dueUser,
  );
  assert.equal(
    dueCorrectResponse.status,
    200,
    await dueCorrectResponse.clone().text(),
  );
  const reviewRow = (qid) =>
    database
      .prepare(
        `SELECT missed, flagged, due_at, due_from_flag, streak
    FROM finals_review_state WHERE user_id=? AND course=? AND question_id=?`,
      )
      .bind(dueUser, "pharmacokinetics", qid)
      .first();
  const dueCorrectRow = await reviewRow(dueCorrectQuestion.id);
  assert.equal(dueCorrectRow.missed, 0);
  assert.equal(dueCorrectRow.flagged, 1);
  assert.equal(
    dueCorrectRow.due_at,
    dueT1 + 3 * day,
    "correct flag-only due drill import advances +3d",
  );
  assert.equal(dueCorrectRow.due_from_flag, 0);
  assert.equal(dueCorrectRow.streak, 1);
  const dueWrongRecord = {
    id: crypto.randomUUID(),
    course: "pharmacokinetics",
    kind: "review",
    title: "Due review drill",
    mode: "study",
    createdAt: dueT2 - 1000,
    updatedAt: dueT2,
    deadline: null,
    submittedAt: dueT2,
    questionIds: [dueWrongQuestion.id],
    reviewSources: [dueSource.id],
    answers: { [dueWrongQuestion.id]: wrongChoice(dueWrongQuestion) },
    flags: [],
    checked: [dueWrongQuestion.id],
    cursor: 0,
  };
  const dueWrongResponse = await request(
    { version: 1, records: [dueWrongRecord] },
    dueUser,
  );
  assert.equal(
    dueWrongResponse.status,
    200,
    await dueWrongResponse.clone().text(),
  );
  const dueWrongRow = await reviewRow(dueWrongQuestion.id);
  assert.equal(dueWrongRow.missed, 1);
  assert.equal(
    dueWrongRow.due_at,
    dueT2 + day,
    "wrong due drill import schedules +1d",
  );
  assert.equal(dueWrongRow.streak, 0);

  console.log(
    "Guest drill import worker: auth, user-scoped IDs, atomic scoring, shared-device isolation, legacy raw-ID migration, due-drill scheduling, legacy review fallback, and retries passed.",
  );
} finally {
  await worker.dispose();
}
