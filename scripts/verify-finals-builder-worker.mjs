import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const customCourses = [
  "pharmaceutical-biotechnology",
  "pharmaceutical-care-i-health-module",
  "principles-of-drug-action-ii",
];
const course = customCourses[1];
const pk = "pharmacokinetics";
const siteLimit = 113;
const reserve = Math.ceil(siteLimit / 5);
const students = Array.from({ length: 25 }, (_, i) => "fixture-student-" + i);
const proof = "The blue classroom card is the marked reference.";
const correct = "Blue classroom card";
const options = [
  correct,
  "Red classroom card",
  "Green classroom card",
  "Purple classroom card",
];
const biotechOptions = [...options, "Orange classroom card"];
const stems = [
  "Which classroom card is the marked reference for this example?",
  "Identify the official sample using the instructors’ observed label.",
  "What designated color was shown during the training orientation?",
  "A student checks their worksheet. Which option belongs in the reference box?",
  "Pick the sample that matches the evidence in the teaching notes.",
  "Which visual aid should an observer log as the designated item?",
  "The assistant needs the primary demonstration material. What should they retrieve?",
];
let providerCalls = 0;
let proposalCount = 0;
let fullLectureTest = false;
const readPages = new Set();
let longExam = false;
let nextFailure;
let nextVerification;
let fixtureError;
let rejectNextSchema = false;
let rejectNextThinking = false;
let outputLimitsRemaining = 0;
let partialOutputLimitsRemaining = 0;
let streamErrorsRemaining = 0;
let streamingRequests = 0;
const failuresByModel = new Map();
const modelCalls = [];
const responseFormats = [];
const thinkingOptions = [];
const writeCounts = [];
const proposalObjectives = [];
const proposalStyles = [];
const proposalPriorStems = [];
const proposalCallsByObjective = new Map();
const unavailableObjectives = new Set();
let emptyAfterProposalCount = Number.POSITIVE_INFINITY;
let forcedBankStem;

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "finals-builder-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    STUDY_AI_API_KEY: "fixture-token",
    FINALS_AI_SITE_TOTAL: String(siteLimit),
    GUIDED_LEARNING_TEXT_MODEL: "fixture-primary",
    GUIDED_LEARNING_TEXT_ALTERNATE: "fixture-alternate",
    GUIDED_LEARNING_OWNER_ID: "fixture-owner",
    FINALS_MAINTENANCE: "true",
    FINALS_AI_ALTERNATE_ENABLED: "true",
  },
  async outboundService(request) {
    try {
      assert.equal(
        request.url,
        "https://litellm.lib.ou.edu/v1/chat/completions",
      );
      ++providerCalls;
      assert.match(request.headers.get("x-request-id") ?? "", /^[a-f0-9]{32}$/);
      const { messages, model, response_format, stream, chat_template_kwargs } =
        await request.json();
      if (stream) streamingRequests++;
      modelCalls.push(model);
      responseFormats.push(response_format?.type ?? "none");
      thinkingOptions.push(Boolean(chat_template_kwargs));
      const input = JSON.parse(messages[1].content);
      if (input.task?.startsWith("Write ")) {
        proposalObjectives.push(input.objective);
        proposalStyles.push(input.style);
        proposalPriorStems.push(...(input.priorStems ?? []));
        const proposalNumber =
          (proposalCallsByObjective.get(input.objective) ?? 0) + 1;
        proposalCallsByObjective.set(input.objective, proposalNumber);
        writeCounts.push(
          Number(/^Write (?:exactly )?(\d+)/.exec(input.task)?.[1]),
        );
        if (unavailableObjectives.has(input.objective))
          return new Response("Provider connection denied", {
            status: 403,
            headers: { "Content-Type": "text/html" },
          });
      }
      if (rejectNextSchema && response_format?.type === "json_schema") {
        rejectNextSchema = false;
        return Response.json(
          {
            error: {
              code: "unsupported_parameter",
              param: "response_format",
              message: "json_schema response format is not supported",
            },
          },
          { status: 400 },
        );
      }
      if (rejectNextThinking && chat_template_kwargs) {
        rejectNextThinking = false;
        return Response.json(
          {
            error: {
              code: "unsupported_parameter",
              param: "chat_template_kwargs",
              message: "chat_template_kwargs is not supported",
            },
          },
          { status: 400 },
        );
      }
      if (outputLimitsRemaining > 0) {
        outputLimitsRemaining--;
        if (stream) {
          return new Response(
            `data: ${JSON.stringify({ id: "fixture-output-limit", choices: [{ delta: {}, finish_reason: "length" }] })}\n\n` +
              "data: [DONE]\n\n",
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        return Response.json({
          choices: [{ message: { content: "" }, finish_reason: "length" }],
        });
      }
      if (partialOutputLimitsRemaining > 0) {
        partialOutputLimitsRemaining--;
        return new Response(
          `data: ${JSON.stringify({ id: "fixture-partial-limit", choices: [{ delta: { content: '{"items":[{"stem":"Partial' }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: "fixture-partial-limit", choices: [{ delta: {}, finish_reason: "length" }] })}\n\n` +
            "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (streamErrorsRemaining > 0 && stream) {
        streamErrorsRemaining--;
        return new Response(
          `data: ${JSON.stringify({ error: { type: "rate_limit_error", message: "Rate limit exceeded" } })}\n\n` +
            "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      let output;
      const modelFailures = failuresByModel.get(model) ?? [];
      const modelFailure = modelFailures.shift();
      if (modelFailure) {
        failuresByModel.set(model, modelFailures);
        if (modelFailure === "access")
          return Response.json(
            { error: { code: "model_not_found" } },
            { status: 404 },
          );
        if (modelFailure === "malformed")
          return Response.json({
            choices: [
              { message: { content: "not valid JSON" }, finish_reason: "stop" },
            ],
          });
        if (modelFailure === "shape")
          return Response.json({
            choices: [
              {
                message: { content: JSON.stringify({ unexpected: true }) },
                finish_reason: "stop",
              },
            ],
          });
      }
      if (input.task?.startsWith("Read every")) {
        for (const [id] of input.evidence) readPages.add(id);
        output = { notes: "Study each lecture and its distinctions." };
      } else if (nextFailure) {
        const { type, retryAfter } = nextFailure;
        nextFailure = undefined;
        if (type === "throttle") {
          assert.match(input.task, /^Solve each question/);
          return Response.json(
            { error: { code: "rate_limit" } },
            {
              status: 429,
              headers: retryAfter ? { "Retry-After": retryAfter } : {},
            },
          );
        }
        assert.match(input.task, /^Write /);
        output = { items: [] };
      } else if (input.task?.startsWith("Write ")) {
        const count = Number(/^Write (?:exactly )?(\d+)/.exec(input.task)?.[1]);
        const proposalNumber =
          proposalCallsByObjective.get(input.objective) ?? 0;
        if (input.evidence) {
          if (fullLectureTest) {
            assert.equal(input.evidence.length, 17);
            assert.ok(
              input.evidence.every(
                ([, text, label]) =>
                  label.includes("Lecture 29") && !text.includes("EXCLUDED"),
              ),
            );
            assert.ok(input.evidence.some(([id]) => id === "S17"));
          }
          const [citation, excerpt] = fullLectureTest
            ? input.evidence.find(([id]) => id === "S17")
            : input.evidence[0];
          const outputOptions =
            input.course === "Pharmaceutical Biotechnology"
              ? biotechOptions
              : options;
          if (proposalNumber > emptyAfterProposalCount) {
            output = { items: [] };
          } else if (forcedBankStem) {
            output = {
              items: [
                {
                  stem: forcedBankStem,
                  options: outputOptions,
                  answer: 0,
                  citation,
                },
              ],
            };
          } else if (excerpt.includes(proof)) {
            output = {
              items: Array.from({ length: count }, () => ({
                stem: longExam
                  ? "Which observation supports the classroom result in case " +
                    ++proposalCount +
                    " of series " +
                    (100 + proposalCount) +
                    "?"
                  : stems[proposalCount++ % stems.length],
                options: outputOptions,
                answer: 0,
                citation,
              })),
            };
          } else {
            const excerptOption = excerpt.slice(0, 70);
            output = {
              items: Array.from({ length: count }, () => ({
                stem: "Which statement is directly supported by the supplied course excerpt?",
                options:
                  input.course === "Pharmaceutical Biotechnology"
                    ? [
                        excerptOption,
                        "An unrelated conflicting statement",
                        "A fabricated course claim",
                        "A citation-free assumption",
                        "A distractor not supported by the excerpt",
                      ]
                    : [
                        excerptOption,
                        "An unrelated conflicting statement",
                        "A fabricated course claim",
                        "A citation-free assumption",
                      ],
                answer: 0,
                citation,
              })),
            };
          }
        } else {
          output = {
            items: Array.from({ length: count }, () => ({
              stem: "A foundational course concept asks which classroom card is the marked reference.",
              options,
              answer: 0,
            })),
          };
        }
      } else if (input.task?.startsWith("Independently check ")) {
        output = {
          items: input.items.map((item) => {
            const answer = "ABCD"[item.options.indexOf(correct)];
            assert.ok(answer);
            return {
              i: item.i,
              decision: "verified",
              answer,
              confidence: 1,
              rationale:
                "The classroom card is the marked foundational reference.",
            };
          }),
        };
      } else if (input.task?.startsWith("Solve ")) {
        output = nextVerification ?? {
          items: input.items.map((item) => {
            const excerpt = input.evidence.find(
              ([id]) => id === item.citation,
            )?.[1];
            assert.ok(excerpt);
            const expected = excerpt.includes(proof)
              ? correct
              : item.options.find(
                  (option) => option.length >= 15 && excerpt.includes(option),
                );
            const answer = "ABCDE"[item.options.indexOf(expected)];
            assert.ok(answer);
            const detailed = input.task.includes(
              "Include three additional fields per item",
            );
            return {
              i: item.i,
              answer,
              quote: excerpt.includes(proof) ? proof : excerpt.slice(0, 100),
              ...(detailed
                ? {
                    reasoning:
                      "The cited course evidence directly supports the selected answer.",
                    trap: "A related concept from another pathway is not the answer to this scenario.",
                    explanations: item.options.map((option) =>
                      option === expected
                        ? "This option is directly supported by the cited course evidence."
                        : "This option is not the relationship supported by the cited course evidence.",
                    ),
                  }
                : {}),
            };
          }),
        };
        nextVerification = undefined;
      } else {
        assert.ok(input.evidence[0].text);
        output = {
          status: "grounded",
          blocks: [
            {
              text: "Fixture response",
              citations: [
                {
                  id: input.evidence[0].id,
                  quote: input.evidence[0].text.slice(0, 100),
                },
              ],
            },
          ],
        };
      }
      if (stream) {
        const content = JSON.stringify(output);
        return new Response(
          `data: ${JSON.stringify({ id: "fixture-stream", choices: [{ delta: { content }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: "fixture-stream", choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return Response.json({
        choices: [
          {
            message: { content: JSON.stringify(output) },
            finish_reason: "stop",
          },
        ],
      });
    } catch (error) {
      fixtureError ??= error;
      return Response.json(
        { error: { message: "Fixture rejected the model call" } },
        { status: 500 },
      );
    }
  },
});

function endpoint(course, isBuilder = false) {
  return (
    "http://localhost/api/finals/" + course + (isBuilder ? "/custom-exams" : "")
  );
}

async function call(user, url, { payload, status = 200 } = {}) {
  const response = await worker.dispatchFetch(url, {
    method: payload ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      "oai-authenticated-user-id": user,
      "oai-authenticated-user-email": user + "@sites.test",
    },
    body: payload && JSON.stringify(payload),
  });
  const body = await response.text();
  if (fixtureError) throw fixtureError;
  if (Array.isArray(status))
    assert.ok(status.includes(response.status), body.slice(0, 400));
  else assert.equal(response.status, status, body.slice(0, 400));
  return JSON.parse(body.trim().split("\n").at(-1));
}

const builder = (user, payload, status = 200, selectedCourse = course) =>
  call(user, endpoint(selectedCourse, true), { payload, status });
// Simulate drafts created by the previous release. The current grounded defaults
// are exercised separately by verify-four-course-worker and guest-ai-worker.
const create = async (
  user,
  total,
  focus,
  status = 201,
  selectedCourse = course,
) => {
  const row = await builder(
    user,
    {
      action: "create",
      id: crypto.randomUUID(),
      title: "Fixture exercise",
      settings: {
        total,
        multipleChoice: total,
        calculations: 0,
        mode: "study",
        focus,
      },
    },
    status,
    selectedCourse,
  );
  if (row.id && status === 201) {
    const db = await worker.getD1Database("DB");
    await db
      .prepare(
        "UPDATE finals_custom_exams SET state=json_remove(state,'$.settings.grounded') WHERE id=?",
      )
      .bind(row.id)
      .run();
    delete row.settings.grounded;
  }
  return row;
};
const advance = (user, { id, revision }, selectedCourse = course) =>
  builder(
    user,
    { action: "advance", id, revision },
    [200, 202],
    selectedCourse,
  );
const resume = (user, { id }) => builder(user, { action: "resume", id });
const createGrounded = (user, total, focus, selectedCourse) =>
  builder(
    user,
    {
      action: "create",
      id: crypto.randomUUID(),
      title: "Grounded fixture exercise",
      settings: {
        total,
        multipleChoice: total,
        calculations: 0,
        mode: "study",
        focus,
        grounded: true,
      },
    },
    201,
    selectedCourse,
  );
async function advanceUntilSettled(user, row, selectedCourse, limit = 12) {
  for (let step = 0; step < limit && row.status === "building"; step++)
    row = await advance(user, row, selectedCourse);
  return row;
}

async function seedCorpus(bucket) {
  const data = JSON.parse(
    await readFile(
      new URL("../data/" + course + ".json", import.meta.url),
      "utf8",
    ),
  );
  const objective = data.objectives[0];
  const pinned = objective.evidencePages[0];
  const documents = data.documents
    .map(({ id, sha256, pages }) => ({ id, sha256, pages }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const pages = [
    { ...pinned, purpose: "teaching", text: objective.title + " " + proof },
  ];
  const manifest = createHash("sha256")
    .update(
      JSON.stringify(
        documents.map(({ id, sha256, pages }) => [id, sha256, pages]),
      ),
    )
    .digest("hex");
  await bucket.put(
    "finals-index/" + course + "/corpus.json",
    JSON.stringify({ course, documents, pages }),
    {
      customMetadata: { revision: "builder-fixture", manifest },
    },
  );
  return { kind: "objectives", ids: [objective.id] };
}

async function seedBiotechnologyPrecisionCorpus(bucket) {
  const courseId = customCourses[0];
  const data = JSON.parse(
    await readFile(
      new URL("../data/" + courseId + ".json", import.meta.url),
      "utf8",
    ),
  );
  const objectives = data.objectives.filter(
    ({ topic }) => topic === "Precision Cancer Medicine",
  );
  const documents = data.documents
    .map(({ id, sha256, pages }) => ({ id, sha256, pages }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const pages = Array.from({ length: 17 }, (_, i) => ({
    documentId: "l29-precision-cancer",
    page: i + 1,
    purpose: "teaching",
    text: proof + " marker " + (i + 1) + " context".repeat(100),
  }));
  pages.push({
    documentId: "l29-precision-cancer",
    page: 18,
    purpose: "practice",
    text: "EXCLUDED",
  });
  for (let i = 1; i <= 6; i++)
    pages.push({
      documentId: "l28-antibodies",
      page: i,
      purpose: "teaching",
      text: proof + " context".repeat(6000),
    });
  const manifest = createHash("sha256")
    .update(
      JSON.stringify(
        documents.map(({ id, sha256, pages }) => [id, sha256, pages]),
      ),
    )
    .digest("hex");
  await bucket.put(
    "finals-index/" + courseId + "/corpus.json",
    JSON.stringify({ course: courseId, documents, pages }),
    {
      customMetadata: {
        revision: "builder-biotech-precision-fixture",
        manifest,
      },
    },
  );
  return objectives;
}

async function count(db, pool) {
  return (
    await db
      .prepare("SELECT COUNT(*) AS total FROM finals_ai_calls WHERE pool=?")
      .bind(pool)
      .first()
  ).total;
}

try {
  const db = await worker.getD1Database("DB");
  const savedState = async (row) =>
    JSON.parse(
      (
        await db
          .prepare("SELECT state FROM finals_custom_exams WHERE id=?")
          .bind(row.id)
          .first()
      ).state,
    );
  for (const migration of (
    await readdir(new URL("../drizzle/", import.meta.url))
  )
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_")
    .sort()) {
    const sql = await readFile(
      new URL("../drizzle/" + migration, import.meta.url),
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
  const focus = await seedCorpus(await worker.getR2Bucket("BUCKET"));
  const user = "fixture-reliability";
  const hybridStatus = await call(user, endpoint(customCourses[0], true));
  assert.equal(
    hybridStatus.generationReady,
    true,
    "The signed builder stays available without a current corpus",
  );
  assert.equal(hybridStatus.corpusReady, false);
  assert.equal(hybridStatus.generationMode, "hybrid");
  assert.equal(hybridStatus.generationIssue, undefined);
  const bucket = await worker.getR2Bucket("BUCKET");
  const precisionObjectives = await seedBiotechnologyPrecisionCorpus(bucket);
  assert.equal(
    (await call("fixture-precision-corpus", endpoint(customCourses[0], true)))
      .corpusReady,
    true,
    "The precision fixture corpus must match the compiled course manifest",
  );
  const biotechData = JSON.parse(
    await readFile(
      new URL("../data/" + customCourses[0] + ".json", import.meta.url),
      "utf8",
    ),
  );
  const precisionFocus = {
    kind: "lectures",
    ids: ["Precision Cancer Medicine"],
  };
  proposalStyles.length = 0;
  proposalPriorStems.length = 0;
  proposalCallsByObjective.clear();
  fullLectureTest = true;
  let precision = await createGrounded(
    "fixture-precision-coverage",
    5,
    precisionFocus,
    customCourses[0],
  );
  precision = await advanceUntilSettled(
    "fixture-precision-coverage",
    precision,
    customCourses[0],
  );
  assert.equal(precision.status, "ready", JSON.stringify(precision));
  assert.equal(precision.readyCount, 5);
  const precisionQuestions = (await savedState(precision)).questions;
  const precisionCounts = precisionObjectives.map(
    ({ id }) =>
      precisionQuestions.filter(({ objectiveIds }) => objectiveIds.includes(id))
        .length,
  );
  assert.deepEqual(
    precisionCounts,
    [2, 2, 1],
    "Five questions should be distributed approximately evenly across three objectives",
  );
  assert.ok(
    precisionQuestions.every(
      ({ id, provenance, sources }) =>
        id.startsWith("custom-") &&
        provenance === "course-evidence" &&
        sources.length > 0,
    ),
  );
  assert.deepEqual(
    proposalStyles.slice(0, 3),
    ["mechanism", "application", "comparison"],
    "Successive source-grounded proposals should use different question structures",
  );
  const catalogStems = new Set(
    Object.values(biotechData.exams)
      .flat()
      .map(({ stem }) => stem),
  );
  assert.ok(
    proposalPriorStems.every((stem) => !catalogStems.has(stem)),
    "Catalog question stems must not be sent to the model as generation material",
  );

  proposalCallsByObjective.clear();
  longExam = true;
  let twenty = await createGrounded(
    "fixture-precision-twenty",
    20,
    precisionFocus,
    customCourses[0],
  );
  twenty = await advanceUntilSettled(
    "fixture-precision-twenty",
    twenty,
    customCourses[0],
    32,
  );
  assert.equal(twenty.readyCount, 20, JSON.stringify(twenty));
  const authored = (await savedState(twenty)).questions;
  assert.deepEqual(
    precisionObjectives.map(
      (o) => authored.filter((q) => q.objectiveIds.includes(o.id)).length,
    ),
    [7, 7, 6],
  );
  assert.ok(authored.every((q) => q.sources[0].page === 17));
  fullLectureTest = false;
  longExam = false;
  let multi = await createGrounded(
    "fixture-multi-lecture",
    1,
    {
      kind: "lectures",
      ids: [
        "Precision Cancer Medicine",
        "Bispecific Antibodies and T-cell Engagers",
      ],
    },
    customCourses[0],
  );
  multi = await advanceUntilSettled(
    "fixture-multi-lecture",
    multi,
    customCourses[0],
  );
  assert.equal(multi.status, "ready", JSON.stringify(multi));
  assert.equal(readPages.size, 23);
  proposalCallsByObjective.clear();
  forcedBankStem = Object.values(biotechData.exams)
    .flat()
    .find(({ stem }) => stem.length <= 275).stem;
  let bankAttempt = await createGrounded(
    "fixture-bank-exclusion",
    1,
    { kind: "objectives", ids: [precisionObjectives[0].id] },
    customCourses[0],
  );
  assert.match(bankAttempt.id, /^[0-9a-f-]{36}$/i, JSON.stringify(bankAttempt));
  assert.ok(
    Number.isSafeInteger(bankAttempt.revision),
    JSON.stringify(bankAttempt),
  );
  bankAttempt = await advance(
    "fixture-bank-exclusion",
    bankAttempt,
    customCourses[0],
  );
  bankAttempt = await advance(
    "fixture-bank-exclusion",
    bankAttempt,
    customCourses[0],
  );
  assert.equal(bankAttempt.status, "paused");
  assert.equal(bankAttempt.pause.kind, "evidence");
  assert.equal(
    bankAttempt.readyCount,
    0,
    "A pre-existing bank stem must not enter an AI exam",
  );
  forcedBankStem = undefined;

  proposalCallsByObjective.clear();
  emptyAfterProposalCount = 1;
  let partialSource = await createGrounded(
    "fixture-source-partial",
    5,
    { kind: "objectives", ids: [precisionObjectives[1].id] },
    customCourses[0],
  );
  partialSource = await advance(
    "fixture-source-partial",
    partialSource,
    customCourses[0],
  );
  partialSource = await advance(
    "fixture-source-partial",
    partialSource,
    customCourses[0],
  );
  partialSource = await advance(
    "fixture-source-partial",
    partialSource,
    customCourses[0],
  );
  partialSource = await advance(
    "fixture-source-partial",
    partialSource,
    customCourses[0],
  );
  assert.equal(partialSource.status, "paused");
  assert.equal(partialSource.readyCount, 2);
  assert.equal(partialSource.pause.kind, "evidence");
  assert.match(partialSource.issue, /Generated 2 of 5 questions/);
  const acceptedPartial = await builder(
    "fixture-source-partial",
    {
      action: "shorten",
      id: partialSource.id,
      revision: partialSource.revision,
    },
    201,
    customCourses[0],
  );
  assert.equal(acceptedPartial.status, "ready");
  assert.equal(acceptedPartial.readyCount, 2);
  assert.equal(acceptedPartial.settings.total, 2);
  const originalPartial = await savedState(partialSource);
  assert.equal(originalPartial.questions.length, 2);
  assert.equal(
    originalPartial.pause.kind,
    "evidence",
    "Keeping a partial copy must preserve the retryable source draft",
  );
  emptyAfterProposalCount = Number.POSITIVE_INFINITY;
  proposalCallsByObjective.clear();
  const all = { kind: "all" };
  for (const selectedCourse of customCourses) {
    const blocked = await create(user, 73, all, 400, selectedCourse);
    assert.match(blocked.error, /72 questions/);
  }
  const wide = await create(user, 72, all);
  assert.equal(wide.settings.total, 72);
  assert.equal((await create(user, 100, focus)).settings.total, 100);
  await db
    .prepare(
      "UPDATE finals_custom_exams SET status='paused', state=json_set(state, '$.settings.total', 100, '$.settings.multipleChoice', 100) WHERE id=?",
    )
    .bind(wide.id)
    .run();
  const legacy = await resume(user, wide);
  assert.equal(legacy.status, "building");
  assert.equal(legacy.settings.total, 100);

  const six = await create(user, 6, focus);
  const beforeConcurrent = providerCalls;
  const overlap = await Promise.all(
    Array.from({ length: 6 }, () => advance(user, six)),
  );
  assert.equal(
    providerCalls - beforeConcurrent,
    1,
    "Concurrent requests acquired the same draft twice",
  );
  const current = overlap.find(({ revision }) => revision === six.revision + 1);
  assert.ok(current);
  assert.equal((await advance(user, six)).revision, current.revision);
  assert.equal(
    providerCalls - beforeConcurrent,
    1,
    "A replay of an older revision ran another model call",
  );
  const verified = await advance(user, current);
  assert.equal(verified.readyCount, 2);
  assert.equal(
    thinkingOptions[0],
    true,
    "The configured study profile must disable hidden thinking on the first builder call",
  );
  let pending = await advance(user, verified);
  assert.equal(pending.readyCount, 2);
  const draft = await savedState(pending);

  for (const retryAfter of ["1.5", undefined]) {
    nextFailure = { type: "throttle", retryAfter };
    const startedAt = Date.now();
    const paused = await advance(user, pending);
    assert.equal(paused.status, "paused");
    assert.equal(paused.pause.kind, "provider-throttled");
    const seconds = retryAfter ? 1500 : 30_000;
    assert.ok(
      paused.pause.retryAt >= startedAt + seconds &&
        paused.pause.retryAt <= Date.now() + seconds + 500,
    );
    assert.equal(paused.readyCount, 2);
    assert.deepEqual((await savedState(paused)).pending, draft.pending);
    assert.deepEqual((await savedState(paused)).questions, draft.questions);
    const calls = providerCalls;
    assert.equal((await resume(user, paused)).status, "paused");
    assert.equal((await advance(user, paused)).status, "paused");
    assert.equal(providerCalls, calls);
    if (retryAfter) {
      await delay(Math.max(0, paused.pause.retryAt - Date.now()) + 30);
    } else {
      // Move the fixture past the persisted deadline without a 30-second test wait.
      await db
        .prepare(
          "UPDATE finals_custom_exams SET state=json_set(state, '$.pause.retryAt', ?) WHERE id=?",
        )
        .bind(Date.now() - 1, paused.id)
        .run();
    }
    pending = await resume(user, paused);
    assert.equal(pending.status, "building");
  }
  let ready = pending;
  while (ready.readyCount < 6) ready = await advance(user, ready);
  assert.equal(ready.status, "ready");
  assert.equal(ready.readyCount, 6);

  const rotateUser = "fixture-proposal-rotation";
  let rotate = await create(rotateUser, 2, all);
  proposalObjectives.length = 0;
  failuresByModel.set("fixture-primary", ["access"]);
  rotate = await advance(rotateUser, rotate);
  rotate = await advance(rotateUser, rotate);
  assert.notEqual(
    proposalObjectives[0],
    proposalObjectives[1],
    "A failed proposal retried the same objective",
  );
  assert.equal((await savedState(rotate)).failedProposalObjective, undefined);

  const catalog = JSON.parse(
    await readFile(
      new URL("../data/" + course + ".json", import.meta.url),
      "utf8",
    ),
  );
  const [availableObjective, ...rejectedObjectives] = catalog.objectives.slice(
    0,
    3,
  );
  const selectiveUser = "fixture-selective-access";
  const selectiveFocus = {
    kind: "objectives",
    ids: [availableObjective, ...rejectedObjectives].map(({ id }) => id),
  };
  let selective = await create(selectiveUser, 3, selectiveFocus);
  await db
    .prepare(
      "UPDATE finals_custom_exams SET state=json_set(state, '$.questions', json(?)) WHERE id=?",
    )
    .bind(
      JSON.stringify([(await savedState(verified)).questions[0]]),
      selective.id,
    )
    .run();
  proposalObjectives.length = 0;
  for (const { title } of rejectedObjectives) unavailableObjectives.add(title);
  try {
    selective = await advance(selectiveUser, selective);
    selective = await advance(selectiveUser, selective);
    assert.deepEqual(new Set(proposalObjectives), unavailableObjectives);
    assert.equal(
      selective.readyCount,
      1,
      "Rejected objectives must preserve verified questions",
    );
    selective = await advance(selectiveUser, selective);
    assert.equal(
      proposalObjectives.at(-1),
      availableObjective.title,
      "Two rejected objectives must not crowd out the available objective",
    );
    assert.equal(
      (await savedState(selective)).pending.items[0].objectiveIds[0],
      availableObjective.id,
    );
  } finally {
    unavailableObjectives.clear();
  }

  const partialUser = "fixture-partial-verification";
  let partial = await create(partialUser, 2, focus);
  partial = await advance(partialUser, partial);
  const partialQuestions = (await savedState(partial)).pending.items;
  assert.equal(partialQuestions.length, 2);
  nextVerification = {
    items: [
      { i: 0, answer: partialQuestions[0].answer, quote: proof },
      { i: 1, answer: partialQuestions[1].answer },
    ],
  };
  partial = await advance(partialUser, partial);
  assert.equal(
    partial.readyCount,
    1,
    "A malformed verifier row discarded a separate valid question",
  );
  assert.equal((await savedState(partial)).providerFailure, undefined);
  const partialState = await savedState(partial);
  assert.ok(
    partialState.knowledgeFallback,
    "Unfilled questions must be retried in a separate step",
  );
  failuresByModel.set("fixture-primary", ["access"]);
  partial = await advance(partialUser, partial);
  assert.equal(
    partial.readyCount,
    1,
    "A fallback failure discarded a verified question",
  );
  assert.deepEqual(
    (await savedState(partial)).knowledgeFallback,
    partialState.knowledgeFallback,
  );

  const duplicateUser = "fixture-duplicate-verification-id";
  let duplicate = await create(duplicateUser, 2, focus);
  duplicate = await advance(duplicateUser, duplicate);
  const duplicateQuestions = (await savedState(duplicate)).pending.items;
  nextVerification = {
    items: [
      { i: 0, answer: duplicateQuestions[0].answer, quote: proof },
      { i: 0, answer: duplicateQuestions[0].answer, quote: proof },
    ],
  };
  duplicate = await advance(duplicateUser, duplicate);
  assert.equal(
    duplicate.readyCount,
    0,
    "Duplicate verifier IDs accepted the same question twice",
  );
  assert.equal((await savedState(duplicate)).providerFailure, undefined);

  const pendingDraft = async (student) => {
    const draft = await create(student, 1, focus);
    const proposed = await advance(student, draft);
    assert.equal(proposed.readyCount, 0);
    assert.ok((await savedState(proposed)).pending);
    return proposed;
  };
  const accessRecoveryUser = "fixture-access-recovery";
  let accessRecovery = await pendingDraft(accessRecoveryUser);
  modelCalls.length = 0;
  responseFormats.length = 0;
  failuresByModel.set("fixture-primary", ["access"]);
  accessRecovery = await advance(accessRecoveryUser, accessRecovery);
  assert.equal(accessRecovery.status, "building");
  assert.ok((await savedState(accessRecovery)).pending);
  accessRecovery = await advance(accessRecoveryUser, accessRecovery);
  assert.equal(accessRecovery.status, "ready");
  assert.deepEqual(
    modelCalls.slice(-2),
    ["fixture-primary", "fixture-primary"],
    "Invalid or transport failures should exhaust the primary formats before switching models",
  );
  assert.ok(
    responseFormats.includes("json_object"),
    "The primary model should retry with simplified JSON mode",
  );

  const schemaFallbackUser = "fixture-schema-fallback";
  let schemaFallback = await create(schemaFallbackUser, 1, focus);
  rejectNextSchema = true;
  schemaFallback = await advance(schemaFallbackUser, schemaFallback);
  assert.ok(
    (await savedState(schemaFallback)).pending,
    "A rejected JSON schema should be repaired with JSON mode",
  );
  schemaFallback = await advance(schemaFallbackUser, schemaFallback);
  assert.equal(schemaFallback.status, "ready");
  assert.equal(
    responseFormats.at(-2),
    "json_object",
    "The same-request schema fallback should switch response format",
  );

  const thinkingFallbackUser = "fixture-thinking-fallback";
  let thinkingFallback = await create(thinkingFallbackUser, 1, focus);
  modelCalls.length = 0;
  responseFormats.length = 0;
  thinkingOptions.length = 0;
  rejectNextThinking = true;
  thinkingFallback = await advance(thinkingFallbackUser, thinkingFallback);
  assert.ok((await savedState(thinkingFallback)).pending);
  assert.deepEqual(modelCalls, ["fixture-primary", "fixture-primary"]);
  assert.deepEqual(responseFormats, ["json_schema", "json_schema"]);
  assert.deepEqual(
    thinkingOptions,
    [true, false],
    "Rejected thinking controls should retry the same structured request without them",
  );

  const outputLimitUser = "fixture-output-limit-shrink";
  let outputLimit = await create(outputLimitUser, 2, focus);
  outputLimitsRemaining = 2;
  outputLimit = await advance(outputLimitUser, outputLimit);
  let outputLimitState = await savedState(outputLimit);
  assert.equal(outputLimit.status, "building");
  assert.equal(outputLimit.providerProgress.serviceCode, "output_limit");
  assert.equal(outputLimit.providerProgress.attempts, 1);
  assert.equal(outputLimitState.providerFailure.serviceCode, "output_limit");
  outputLimitsRemaining = 2;
  outputLimit = await advance(outputLimitUser, outputLimit);
  outputLimitState = await savedState(outputLimit);
  assert.equal(
    writeCounts.at(-1),
    1,
    "An output limit should shrink the next proposal to one question",
  );
  assert.equal(outputLimitState.providerFailure, undefined);
  assert.equal(
    outputLimitState.knowledgeFallback.objectiveId,
    outputLimit.settings.focus.ids[0],
  );
  assert.equal(outputLimitState.knowledgeFallback.count, 2);
  assert.equal(outputLimitState.knowledgeFallback.failures, 0);
  assert.equal(
    outputLimit.status,
    "building",
    "A repeated output limit should queue hybrid fallback without pausing",
  );

  const partialOutputUser = "fixture-partial-output-limit";
  let partialOutput = await create(partialOutputUser, 2, focus);
  const partialCallsBefore = providerCalls;
  outputLimitsRemaining = 0;
  partialOutputLimitsRemaining = 2;
  partialOutput = await advance(partialOutputUser, partialOutput);
  assert.equal(
    partialOutput.providerProgress.serviceCode,
    "output_limit",
    "A partial non-empty stream with finish_reason length must preserve output_limit classification",
  );
  partialOutput = await advance(partialOutputUser, partialOutput);
  assert.equal(
    providerCalls - partialCallsBefore,
    2,
    "A length limit must shrink immediately without a same-request repair",
  );
  assert.ok(
    (await savedState(partialOutput)).knowledgeFallback,
    "A repeated partial output limit must queue the exact hybrid fallback",
  );

  const streamErrorUser = "fixture-stream-error";
  let streamError = await create(streamErrorUser, 1, focus);
  outputLimitsRemaining = 0;
  streamErrorsRemaining = 1;
  streamError = await advance(streamErrorUser, streamError);
  assert.equal(streamError.status, "paused", JSON.stringify(streamError));
  assert.equal(
    streamError.pause.kind,
    "provider-throttled",
    "SSE rate-limit errors should not be classified as generic unavailability",
  );

  const malformedRepairUser = "fixture-malformed-repair";
  let malformedRepair = await create(malformedRepairUser, 1, focus);
  failuresByModel.set("fixture-primary", ["malformed"]);
  malformedRepair = await advance(malformedRepairUser, malformedRepair);
  assert.ok(
    (await savedState(malformedRepair)).pending,
    "A malformed response should receive one immediate repair attempt",
  );
  assert.equal(responseFormats.at(-1), "json_object");
  malformedRepair = await advance(malformedRepairUser, malformedRepair);
  assert.equal(malformedRepair.status, "ready");

  const manualUser = "fixture-manual-pause";
  let manualDraft = await create(manualUser, 1, focus);
  manualDraft = await builder(manualUser, {
    action: "pause",
    id: manualDraft.id,
  });
  assert.equal(manualDraft.pause.kind, "user");
  const automatic = await builder(manualUser, {
    action: "resume",
    id: manualDraft.id,
    automatic: true,
  });
  assert.equal(
    automatic.status,
    "paused",
    "automatic recovery must not undo a deliberate pause",
  );
  manualDraft = await resume(manualUser, manualDraft);
  assert.equal(manualDraft.status, "building");

  const timeoutUser = "fixture-timeout-resume";
  let timeoutDraft = await create(timeoutUser, 1, focus);
  await db
    .prepare(
      "UPDATE finals_custom_exams SET status='paused', state=json_set(state, '$.pause.kind', 'provider-timeout', '$.pause.retryAt', ?, '$.providerFailure.kind', 'provider-timeout', '$.providerFailure.attempts', 6) WHERE id=?",
    )
    .bind(Date.now() - 1, timeoutDraft.id)
    .run();
  timeoutDraft = await builder(timeoutUser, {
    action: "resume",
    id: timeoutDraft.id,
    automatic: true,
  });
  assert.equal(
    timeoutDraft.status,
    "building",
    "Automatic resume accepts persisted provider timeout pauses",
  );
  assert.equal((await savedState(timeoutDraft)).providerFailure.attempts, 0);

  const outputFailureUser = "fixture-output-failure";
  let outputFailure = await pendingDraft(outputFailureUser);
  const beforeOutputQuestions = (await savedState(outputFailure)).questions;
  failuresByModel.set("fixture-primary", [
    "shape",
    "shape",
    "malformed",
    "malformed",
    "malformed",
    "malformed",
  ]);
  for (let attempt = 0; attempt < 3; attempt++) {
    outputFailure = await advance(outputFailureUser, outputFailure);
    assert.equal(outputFailure.status, "building");
  }
  const abandoned = await savedState(outputFailure);
  assert.equal(
    abandoned.pending,
    undefined,
    "Repeated invalid verification should discard the unusable batch",
  );
  assert.ok(
    abandoned.knowledgeFallback,
    "Repeated invalid verification should queue a separately checked fallback",
  );
  assert.equal(abandoned.providerFailure, undefined);
  assert.deepEqual(
    (await savedState(outputFailure)).questions,
    beforeOutputQuestions,
  );
  failuresByModel.clear();
  outputFailure = await advance(outputFailureUser, outputFailure);
  assert.equal(outputFailure.status, "building");
  outputFailure = await advance(outputFailureUser, outputFailure);
  assert.equal(
    outputFailure.status,
    "ready",
    "The general-knowledge fallback should replace an unverifiable course batch",
  );

  const shrinkUser = "fixture-one-question-shrink";
  let shrink = await create(shrinkUser, 3, focus);
  failuresByModel.set("fixture-primary", [
    "shape",
    "shape",
    "malformed",
    "malformed",
    "shape",
    "shape",
  ]);
  for (let attempt = 0; attempt < 3; attempt++) {
    shrink = await advance(shrinkUser, shrink);
    assert.equal(shrink.status, "building");
  }
  assert.ok(
    (await savedState(shrink)).knowledgeFallback,
    "Persistent malformed output should queue hybrid fallback",
  );
  assert.equal(
    writeCounts.at(-1),
    1,
    "The recovery ladder should shrink the proposal batch to one question",
  );
  failuresByModel.clear();
  assert.equal(shrink.status, "building");
  while (shrink.status === "building")
    shrink = await advance(shrinkUser, shrink);
  assert.equal(
    shrink.status,
    "paused",
    "Repeated duplicate fallback questions must pause without silently shortening the exam",
  );
  assert.ok(
    shrink.readyCount >= 1,
    "Verified fallback questions are preserved when the remaining demand cannot be met",
  );

  const accessFailureUser = "fixture-access-failure";
  let accessFailure = await pendingDraft(accessFailureUser);
  const beforeAccessQuestions = (await savedState(accessFailure)).questions;
  const beforeAccessPending = (await savedState(accessFailure)).pending;
  failuresByModel.set("fixture-primary", [
    "access",
    "access",
    "access",
    "access",
    "access",
    "access",
  ]);
  for (let attempt = 0; attempt < 5; attempt++) {
    accessFailure = await advance(accessFailureUser, accessFailure);
    assert.equal(accessFailure.status, "building");
  }
  accessFailure = await advance(accessFailureUser, accessFailure);
  assert.equal(accessFailure.status, "paused");
  assert.equal(accessFailure.pause.kind, "provider-access");
  assert.ok(accessFailure.pause.retryAt > Date.now());
  assert.match(
    accessFailure.issue,
    /could not complete this batch after six consecutive attempts/,
  );
  assert.deepEqual(
    (await savedState(accessFailure)).pending,
    beforeAccessPending,
  );
  assert.deepEqual(
    (await savedState(accessFailure)).questions,
    beforeAccessQuestions,
  );
  await db
    .prepare(
      "UPDATE finals_custom_exams SET state=json_set(state, '$.pause.retryAt', ?) WHERE id=?",
    )
    .bind(Date.now() - 1, accessFailure.id)
    .run();
  accessFailure = await resume(accessFailureUser, accessFailure);
  accessFailure = await advance(accessFailureUser, accessFailure);
  assert.equal(
    accessFailure.status,
    "ready",
    "Resuming a provider-access pause did not retry the saved pending batch",
  );

  let knowledgeFallback = await create(user, 1, focus);
  nextFailure = { type: "empty" };
  knowledgeFallback = await advance(user, knowledgeFallback);
  assert.equal(knowledgeFallback.status, "building");
  assert.ok(
    (await savedState(knowledgeFallback)).knowledgeFallback,
    "An empty proposal should queue one bounded fallback step",
  );
  knowledgeFallback = await advance(user, knowledgeFallback);
  assert.equal(
    (await savedState(knowledgeFallback)).pending.provenance,
    "general-knowledge",
  );
  knowledgeFallback = await advance(user, knowledgeFallback);
  assert.equal(knowledgeFallback.status, "ready");
  const [knowledgeQuestion] = (await savedState(knowledgeFallback)).questions;
  assert.equal(knowledgeQuestion.provenance, "general-knowledge");
  assert.deepEqual(knowledgeQuestion.sources, []);

  const drafts = await Promise.all(
    students.map((student) => create(student, 1, focus)),
  );
  const proposals = await Promise.all(
    students.map((student, i) => advance(student, drafts[i])),
  );
  const lingering = await db
    .prepare("SELECT COUNT(*) AS total FROM finals_ai_active")
    .first();
  assert.equal(
    lingering.total,
    0,
    "Completed provider attempts must release admission leases",
  );
  const exams = await Promise.all(
    students.map((student, i) => advance(student, proposals[i])),
  );
  assert.ok(
    exams.every(
      ({ status, readyCount }) => status === "ready" && readyCount === 1,
    ),
    JSON.stringify(
      exams.filter(
        ({ status, readyCount }) => status !== "ready" || readyCount !== 1,
      ),
    ),
  );

  const pressure = await Promise.all(
    students.map((student) => create(student, 10, focus)),
  );
  const beforePressure = await count(db, "builder");
  const afterPressure = await Promise.all(
    students.map((student, i) => advance(student, pressure[i])),
  );
  assert.ok(
    afterPressure.every(
      ({ status, pause }) =>
        status === "building" && pause?.kind !== "daily-limit",
    ),
  );
  assert.equal(
    await count(db, "builder"),
    beforePressure + students.length,
    "recordCall may record usage but does not cap builder calls",
  );

  const legacyDailyLimit = afterPressure[0];
  await db
    .prepare(
      "UPDATE finals_custom_exams SET status='paused', state=json_set(state, '$.pause.kind', 'daily-limit', '$.pause.retryAt', ?, '$.issue', 'Legacy daily limit') WHERE id=?",
    )
    .bind(Date.now() + 86_400_000, legacyDailyLimit.id)
    .run();
  const legacyResumed = await resume(students[0], legacyDailyLimit);
  assert.equal(
    legacyResumed.status,
    "building",
    "legacy daily-limit pause should resume immediately",
  );
  assert.equal(legacyResumed.pause, undefined);

  const drift = await create("fixture-focus-drift", 1, focus);
  await db
    .prepare(
      "UPDATE finals_custom_exams SET state=json_set(state, '$.settings.focus.ids[0]', 'REMOVED-OBJECTIVE') WHERE id=?",
    )
    .bind(drift.id)
    .run();
  const drifted = await advance("fixture-focus-drift", drift);
  assert.equal(drifted.status, "paused");
  assert.equal(
    drifted.pause.kind,
    "focus-changed",
    "removed catalog objectives must pause without discarding the draft",
  );

  const tutor = (student) =>
    call(student, endpoint(pk), {
      payload: {
        action: "send",
        chatId: crypto.randomUUID(),
        turnId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        mode: "ask",
        text: "What is vancomycin AUC?",
      },
    });
  const tutorReplies = await Promise.all(students.slice(0, reserve).map(tutor));
  assert.ok(
    tutorReplies.every(
      ({ chat }) => chat.messages.at(-1).status === "grounded",
    ),
  );
  const beforeFull = providerCalls;
  await tutor(students[reserve]);
  assert.ok(
    providerCalls > beforeFull,
    "Tutor calls continue after old site quota thresholds",
  );
  assert.equal(
    await count(db, "learner"),
    reserve + 1,
    "Tutor calls continue beyond the former site quota",
  );

  const controls = await Promise.all(
    students.map((student, i) =>
      call(student, endpoint(course), {
        payload: {
          action: "start",
          id: crypto.randomUUID(),
          mode: "study",
          customExamId: exams[i].id,
        },
      }),
    ),
  );
  assert.ok(controls.every(({ total }) => total === 1));
  const ordinary = await call(students[0], endpoint(pk), {
    payload: {
      action: "start",
      id: crypto.randomUUID(),
      mode: "exam",
      version: "V1",
    },
  });
  assert.ok(ordinary.total > 1);
  const question = ordinary.questions.find(({ options }) => options.length);
  const answered = await call(students[0], endpoint(pk), {
    payload: {
      action: "save",
      id: ordinary.id,
      revision: ordinary.revision,
      qid: question.id,
      answer: "A",
    },
  });
  const graded = await call(students[0], endpoint(pk), {
    payload: {
      action: "submit",
      id: ordinary.id,
      revision: answered.revision,
    },
  });
  assert.ok(graded.feedback[question.id]);
  assert.equal(
    providerCalls,
    beforeFull + 1,
    "Ordinary practice remains independent of AI availability",
  );
  assert.ok(
    streamingRequests > 0,
    "Builder calls should use streaming completions",
  );

  const adminProbe = async (user, profile, status = 200, cycle = 1) => {
    const response = await worker.dispatchFetch(
      "http://localhost/api/finals-admin?action=builder-probe&profile=" +
        profile +
        "&cycle=" +
        cycle,
      {
        method: "POST",
        headers: {
          "oai-authenticated-user-id": user,
          "oai-authenticated-user-email": user + "@sites.test",
        },
      },
    );
    const text = await response.text();
    if (fixtureError) throw fixtureError;
    assert.equal(response.status, status, text.slice(0, 400));
    return JSON.parse(text);
  };
  await adminProbe("not-owner", "primary", 403);
  const canary = await adminProbe("fixture-owner", "primary");
  assert.equal(canary.valid, true);
  assert.deepEqual(canary.stages, [
    "course-proposal",
    "course-verification",
    "knowledge-proposal",
    "knowledge-verification",
  ]);
  let alternateCanary;
  for (let cycle = 1; cycle <= 3; cycle++)
    alternateCanary = await adminProbe(
      "fixture-owner",
      "alternate",
      200,
      cycle,
    );
  assert.equal(alternateCanary.valid, true);
  assert.equal(alternateCanary.streak, 3);
  assert.equal(
    alternateCanary.eligible,
    true,
    "three distinct structured cycles should pass the alternate gate",
  );
  console.log(
    "Verified balanced objective coverage, source-grounded variation, source exhaustion, bank exclusion, partial-exam acceptance, structured-output recovery, builder canaries, concurrent learners, legacy pauses, and lease replays.",
  );
} finally {
  await worker.dispose();
}
