import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const base = "http://localhost/api/chat";
const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const encoding = new TextEncoder();
const main =
  "Bioavailability is the fraction of an administered dose that reaches the systemic circulation unchanged. [S1] Compare IV and oral formulations to understand the effect of absorption and first-pass metabolism.";
let providerFinished = false;
let compactions = 0;
let stopProviderFinished = false;
const handoffModels = [];
const outboundMessages = [];

function reply(text, duration = 90, finish = () => {}) {
  let timer;
  return new Response(
    new ReadableStream({
      start(controller) {
        const packet = (value) =>
          encoding.encode("data: " + JSON.stringify(value) + "\n\n");
        controller.enqueue(packet({ choices: [{ delta: { content: text } }] }));
        timer = setTimeout(() => {
          finish();
          controller.enqueue(
            packet({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 22, completion_tokens: 12 },
            }),
          );
          controller.enqueue(encoding.encode("data: [DONE]\n\n"));
          controller.close();
        }, duration);
      },
      cancel() {
        clearTimeout(timer);
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "private-chat-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    FINALS_PRIVATE_CHAT: "true",
    GUIDED_LEARNING_OWNER_ID: "owner",
    GUIDED_LEARNING_OWNER_EMAIL: "owner@test.invalid",
    STUDY_AI_API_KEY: "fixture",
    FINALS_GUEST_SIGNING_KEY: "fixture-guest-signing-key-for-worker-tests",
  },
  async outboundService(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/embeddings"))
      return new Response(null, { status: 403 });
    assert.equal(url.pathname, "/v1/chat/completions");
    const body = await request.json();
    assert.equal(request.headers.get("authorization"), "Bearer fixture");
    outboundMessages.push(body.messages);
    const content = body.messages[0].content;
    const last = body.messages.at(-1).content;
    if (last === "Reply with exactly the word READY.") {
      if (!body.reasoning_effort)
        assert.deepEqual(body.chat_template_kwargs, {
          thinking: false,
          enable_thinking: false,
        });
      return reply("READY", 10);
    }
    if (
      Array.isArray(last) &&
      last.some(({ type }) => type === "video_url") &&
      typeof last[0]?.text === "string" &&
      last[0].text.startsWith("Describe the evidence")
    ) {
      handoffModels.push(body.model);
      if (body.model === "Qwen3.8 Flash Next")
        return Response.json(
          { error: { message: "Unavailable" } },
          { status: 503 },
        );
      return reply("[00:05] Slide showing renal clearance formula.", 10);
    }
    if (Array.isArray(last) && last.some(({ type }) => type === "image_url"))
      return reply("Red", 10);
    if (Array.isArray(last) && last.some(({ type }) => type === "video_url"))
      return reply("Blue", 10);
    if (content.startsWith("Classify the supplied answer"))
      return reply('{"eligible":true}', 10);
    if (content.startsWith("Create a dense study conversation memory")) {
      compactions++;
      return reply(
        JSON.stringify({
          facts: ["Bioavailability"],
          decisions: [],
          openQuestions: [],
          studyState: [],
          activeSkills: [],
          sourceReferences: [],
        }),
        10,
      );
    }
    if (content.startsWith("Independently solve")) {
      assert.equal(JSON.parse(last).questions[0].answer, undefined);
      return reply(
        JSON.stringify({
          checks: [
            {
              index: 0,
              answer: 0,
              unambiguous: true,
              source: "S1",
              quote:
                "Bioavailability measures how much drug reaches the systemic circulation.",
            },
          ],
        }),
        10,
      );
    }
    if (typeof last === "string" && last.startsWith("Create a quiz using")) {
      return reply(
        JSON.stringify({
          title: "Bioavailability quiz",
          questions: [
            {
              prompt: "What is absolute bioavailability for IV dosing?",
              choices: ["100%", "50%"],
              answer: 0,
              rationale: "An IV dose enters the systemic circulation directly.",
            },
          ],
        }),
        20,
      );
    }
    if (last === "Missing finish reason")
      return new Response(
        'data: {"choices":[{"delta":{"content":"A partial answer."}}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    if (last === "Hello") return reply("Hi. What are you studying?", 10);
    if (last === "How does that compare with IV?")
      return reply("IV comparison with an invalid source [S99].", 10);
    return reply(
      main,
      last === "Stop after the first delta" ? 12_000 : 300,
      () => {
        providerFinished = true;
        if (last === "Stop after the first delta") stopProviderFinished = true;
      },
    );
  },
});

const origin = "http://localhost";
const csrf = { Origin: origin, "Sec-Fetch-Site": "same-origin" };
const owner = {
  "Content-Type": "application/json",
  ...csrf,
  "oai-authenticated-user-id": "owner",
  "oai-authenticated-user-email": "owner@test.invalid",
};
const other = {
  ...owner,
  "oai-authenticated-user-id": "other",
  "oai-authenticated-user-email": "other@test.invalid",
};
const guest = { "Content-Type": "application/json", ...csrf };
const withoutCsrf = (headers) => {
  const next = { ...headers };
  delete next.Origin;
  delete next["Sec-Fetch-Site"];
  return next;
};
const rejectedCsrf = [
  { ...owner, Origin: "https://evil.example" },
  { ...owner, "Sec-Fetch-Site": "same-site" },
  { ...owner, "Sec-Fetch-Site": "cross-site" },
  withoutCsrf(owner),
];
const req = (path, method = "GET", headers = owner, payload) =>
  worker.dispatchFetch(base + path, {
    method,
    headers,
    ...(payload !== undefined && { body: JSON.stringify(payload) }),
  });

async function result(response, status = 200) {
  const body = await response.text();
  assert.equal(response.status, status, body);
  return body ? JSON.parse(body) : null;
}

async function readStream(response, received) {
  if (response.status !== 200) assert.fail(await response.text());
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const [event, data] = buffer.slice(0, boundary).split("\n");
      const row = { event: event.slice(7), data: JSON.parse(data.slice(6)) };
      events.push(row);
      await received?.(row);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
    }
  }
  return events;
}

try {
  const db = await worker.getD1Database("DB");
  for (const file of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()) {
    const sql = await readFile(
      new URL(`../drizzle/${file}`, import.meta.url),
      "utf8",
    );
    await db.batch(
      sql
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
  }
  const course = "pharmacokinetics";
  const data = JSON.parse(
    await readFile(new URL(`../data/${course}.json`, import.meta.url), "utf8"),
  );
  const documents = data.documents.map(({ id, pages, sha256 }) => ({
    id,
    pages,
    sha256,
  }));
  const identity = [...documents]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  const manifest = createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex");
  const document = documents.find(
    ({ id, pages }) => data.finalScope.teaching[id] === true && pages >= 7,
  ).id;
  const bucket = await worker.getR2Bucket("BUCKET");
  await bucket.put(
    `finals-index/${course}/corpus.json`,
    JSON.stringify({
      course,
      documents,
      pages: [
        {
          documentId: document,
          page: 7,
          text: "Bioavailability measures how much drug reaches the systemic circulation.",
          purpose: "teaching",
        },
        {
          documentId: "practice-v1",
          page: 1,
          text: "Question 3. How does the route affect bioavailability?",
          purpose: "practice",
        },
        {
          documentId: "practice-v1-key",
          page: 1,
          text: "Question 3. Route comparison.\nCorrect answer: IV reaches systemic circulation directly.",
          purpose: "key",
        },
      ],
    }),
    { customMetadata: { manifest, revision: "fixture" } },
  );

  assert.equal((await req("/threads", "GET", guest)).status, 404);
  assert.equal((await req("/threads", "GET", other)).status, 404);
  const emailMatch = {
    ...other,
    "oai-authenticated-user-email": "owner@test.invalid",
  };
  for (const headers of [guest, other, emailMatch]) {
    for (const pathname of [
      "/chat",
      "/chat/source/example/example",
      "/settings/question-reports",
      "/api/chat/models",
      "/api/chat/threads/example/attachments",
      "/api/chat/threads/example/attachments/example",
    ]) {
      assert.equal(
        (await worker.dispatchFetch("http://localhost" + pathname, { headers }))
          .status,
        404,
        pathname,
      );
    }
    assert.equal(
      (
        await worker.dispatchFetch(
          "http://localhost/api/finals-admin?view=question-reports",
          { headers },
        )
      ).status,
      headers === guest ? 401 : 403,
      "/api/finals-admin?view=question-reports",
    );
    const home = await worker.dispatchFetch("http://localhost/", { headers });
    assert.doesNotMatch(
      await home.text(),
      /href="\/chat"|Question maintenance/,
    );
  }
  const ownerHome = await worker.dispatchFetch("http://localhost/", {
    headers: owner,
  });
  assert.match(await ownerHome.text(), /Question maintenance/);
  assert.equal(
    (
      await worker.dispatchFetch("http://localhost/settings/question-reports", {
        headers: owner,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await worker.dispatchFetch(
        "http://localhost/api/finals-admin?view=question-reports",
        { headers: owner },
      )
    ).status,
    200,
  );
  assert.equal(
    (await worker.dispatchFetch("http://localhost/chat", { headers: other }))
      .status,
    404,
  );
  const study = (headers, payload, course = "pharmacokinetics") =>
    worker.dispatchFetch("http://localhost/api/finals/" + course + "/study", {
      headers,
      method: payload ? "POST" : "GET",
      body: payload ? JSON.stringify(payload) : undefined,
    });
  const card = {
    kind: "card",
    id: "test",
    title: "Recall",
    body: "Test the source",
    updatedAt: Date.now(),
  };
  const batch = { account: "owner", items: [card] };
  assert.equal((await study(guest, batch)).status, 401);
  assert.equal((await study(other, batch)).status, 409);
  assert.equal((await study(owner, batch)).status, 200);
  for (const headers of rejectedCsrf) {
    assert.equal((await study(headers, batch)).status, 403);
  }
  assert.equal((await result(await study(owner))).items[0].title, card.title);
  assert.equal((await result(await study(other))).items.length, 0);
  assert.equal(
    (await result(await study(owner, undefined, "pharmacy-practice-iii"))).items
      .length,
    0,
  );
  assert.equal(
    (
      await study(owner, {
        ...batch,
        items: [{ ...card, href: "https://invalid.example/" }],
      })
    ).status,
    409,
  );
  await study(owner, {
    ...batch,
    items: [{ ...card, deleted: true, updatedAt: card.updatedAt + 1 }],
  });
  await study(owner, batch);
  assert.equal((await result(await study(owner))).items[0].deleted, true);
  const initial = await result(await req("/models"));
  assert.equal(initial.models[0].status, "unverified");
  const { capability } = await result(
    await req("/models/probe", "POST", owner, { key: "deepseek" }),
  );
  assert.deepEqual(capability.efforts, ["off", "low", "high", "max"]);
  assert.deepEqual(capability.media, ["image"]);
  const embedding = await result(
    await req("/models/probe", "POST", owner, { key: "embeddings" }),
  );
  assert.equal(embedding.capability.reason, "HTTP 403");
  assert.equal((await result(await req("/models"))).retrieval, "full-text");
  for (const headers of rejectedCsrf) {
    assert.equal(
      (await req("/threads", "POST", headers, { title: "Rejected" })).status,
      403,
    );
  }

  // Course tutor conversations are available to guests and accounts, but stay
  // isolated by principal and course and never expose owner-only model probes.
  const tutorBase = `http://localhost/api/finals/${course}/tutor-chat`;
  const tutor = (path, method = "GET", headers = guest, payload) =>
    worker.dispatchFetch(tutorBase + path, {
      method,
      headers,
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
    });
  for (const headers of [guest, other, owner]) {
    assert.equal((await tutor("/models", "GET", headers)).status, 200);
    assert.equal(
      (await tutor("/models/probe", "POST", headers, { key: "deepseek" }))
        .status,
      404,
    );
  }
  const createdGuest = await tutor("/threads", "POST", guest, {
    title: "Guest tutor",
  });
  const cookie = createdGuest.headers.get("set-cookie");
  assert.match(cookie || "", /HttpOnly/i);
  const guestThread = (await result(createdGuest, 201)).thread;
  const guestWithCookie = { ...guest, Cookie: cookie.split(";")[0] };
  const pinned = await result(
    await tutor("/threads/" + guestThread.id, "PATCH", guestWithCookie, {
      pinned: true,
    }),
  );
  assert.equal(pinned.thread.pinned, 1);
  assert.equal(
    (
      await tutor("/threads/" + guestThread.id, "PATCH", other, {
        pinned: false,
      })
    ).status,
    404,
  );
  assert.equal(
    (await tutor(`/threads/${guestThread.id}`, "GET", guestWithCookie)).status,
    200,
  );
  assert.equal(
    (await tutor(`/threads/${guestThread.id}`, "GET", other)).status,
    404,
  );
  assert.equal(
    (await tutor(`/threads/${guestThread.id}`, "GET", owner)).status,
    404,
  );
  assert.equal(
    (await req(`/threads/${guestThread.id}`, "GET", owner)).status,
    404,
  );
  const otherThread = (
    await result(
      await tutor("/threads", "POST", other, { title: "Account tutor" }),
      201,
    )
  ).thread;
  assert.equal(
    (await tutor(`/threads/${otherThread.id}`, "GET", guestWithCookie)).status,
    404,
  );
  assert.equal(
    (await tutor(`/threads/${otherThread.id}`, "GET", owner)).status,
    404,
  );
  const tutorRun = (text, studyContext) =>
    tutor(`/threads/${guestThread.id}/runs`, "POST", guestWithCookie, {
      id: crypto.randomUUID(),
      model: "deepseek",
      effort: "off",
      text,
      studyContext,
    });
  const firstTutorEvents = await readStream(
    await tutorRun("Explain bioavailability.", {
      label: "Question 3",
      context: "Student chose B. Bioavailability is tested in this question.",
    }),
  );
  const firstRequest = outboundMessages.find(
    (messages) =>
      messages[0].content.includes("Pharmacokinetics tutor") &&
      messages.at(-1).role === "user",
  );
  assert.match(
    firstRequest.at(-1).content,
    /Student chose B[\s\S]*Explain bioavailability\.$/,
  );
  const tutorAnswer = firstTutorEvents.find(({ event }) => event === "done")
    .data.message;
  const followUp = await readStream(
    await tutorRun("How does that compare with IV?"),
  );
  const comparison = followUp.find(({ event }) => event === "done").data
    .message;
  assert.equal(
    comparison.text,
    "IV comparison with an invalid source (source unverified).",
  );
  assert.deepEqual(comparison.citations, []);
  const followUpRequest = outboundMessages.find(
    (messages) => messages.at(-1).content === "How does that compare with IV?",
  );
  assert.doesNotMatch(
    followUpRequest.find(({ role }) => role === "assistant").content,
    /\[S1\]/,
  );
  const history = JSON.stringify(followUpRequest);
  assert.match(history, /Student chose B/);
  assert.match(history, /Explain bioavailability/);
  assert.match(history, /How does that compare with IV/);
  assert.match(history, /Bioavailability/i);
  assert.match(
    history,
    /Bioavailability measures how much drug reaches the systemic circulation/i,
  );
  assert.match(history, /pharmacokinetics/i);
  const quizEventsTutor = await readStream(
    await tutor(`/threads/${guestThread.id}/runs`, "POST", guestWithCookie, {
      id: crypto.randomUUID(),
      model: "deepseek",
      effort: "off",
      quizFromId: tutorAnswer.id,
    }),
  );
  const tutorQuiz = quizEventsTutor.find(({ event }) => event === "done").data
    .message.quiz;
  assert.ok(tutorQuiz.questions.length);
  const attachmentBytes = Buffer.from("Bioavailability study notes");
  const tutorFile = await result(
    await worker.dispatchFetch(
      `${tutorBase}/threads/${guestThread.id}/attachments?name=notes.txt`,
      {
        method: "POST",
        headers: {
          ...csrf,
          Cookie: guestWithCookie.Cookie,
          "content-type": "text/plain",
          "content-length": String(attachmentBytes.length),
        },
        body: attachmentBytes,
      },
    ),
    201,
  );
  assert.ok(tutorFile.attachment.id);
  assert.equal(
    (
      await tutor(
        `/threads/${guestThread.id}/attachments/${tutorFile.attachment.id}`,
        "GET",
        other,
      )
    ).status,
    404,
  );
  const signedRun = await tutor(
    `/threads/${otherThread.id}/runs`,
    "POST",
    other,
    {
      id: crypto.randomUUID(),
      model: "deepseek",
      effort: "off",
      text: "Explain bioavailability.",
    },
  );
  assert.ok(
    (await readStream(signedRun)).some(({ event }) => event === "done"),
  );
  await readStream(await tutorRun("Explain V1 question 3."));
  const lookup = outboundMessages.find(
    (messages) => messages.at(-1).content === "Explain V1 question 3.",
  );
  assert.match(lookup[0].content, /How does the route affect bioavailability/);
  assert.match(lookup[0].content, /IV reaches systemic circulation directly/);
  const courseIds = [
    "pharmacokinetics",
    "pharmaceutical-biotechnology",
    "pharmaceutical-care-i-health-module",
    "pharmacy-practice-iii",
    "principles-of-drug-action-ii",
    "public-health-policy",
  ];
  for (const courseId of courseIds) {
    const courseData = JSON.parse(
      await readFile(
        new URL(`../data/${courseId}.json`, import.meta.url),
        "utf8",
      ),
    );
    const response = await result(
      await worker.dispatchFetch(
        `http://localhost/api/finals/${courseId}/tutor-chat/sources`,
        { headers: other },
      ),
    );
    assert.deepEqual(
      new Set(response.sources.map(({ id }) => id)),
      new Set(courseData.documents.map(({ id }) => `${courseId}:${id}`)),
    );
    if (courseId !== course) {
      assert.equal(
        (
          await worker.dispatchFetch(
            `http://localhost/api/finals/${courseId}/tutor-chat/threads/${guestThread.id}`,
            { headers: guestWithCookie },
          )
        ).status,
        404,
      );
      const rejected = await tutor(
        `/threads/${guestThread.id}/runs`,
        "POST",
        guestWithCookie,
        {
          id: crypto.randomUUID(),
          model: "deepseek",
          effort: "off",
          text: "Explain this",
          sourceIds: [`${courseId}:${courseData.documents[0].id}`],
        },
      );
      assert.equal(rejected.status, 400);
    }
  }

  const missingSession = await result(
    await worker.dispatchFetch("http://localhost/api/finals/tutor-import", {
      method: "POST",
      headers: other,
    }),
  );
  assert.equal(missingSession.status, "missing_session");
  assert.equal(missingSession.threads, 0);
  assert.equal(missingSession.skills, 0);
  assert.equal(missingSession.imported, 0);
  const transfer = await result(
    await worker.dispatchFetch("http://localhost/api/finals/tutor-import", {
      method: "POST",
      headers: { ...other, Cookie: guestWithCookie.Cookie },
    }),
    200,
  );
  assert.equal(transfer.status, "imported");
  assert.equal(transfer.threads, 1);
  assert.equal(transfer.skills, 0);
  assert.ok(transfer.imported >= transfer.threads);
  const emptyTransfer = await result(
    await worker.dispatchFetch("http://localhost/api/finals/tutor-import", {
      method: "POST",
      headers: { ...other, Cookie: guestWithCookie.Cookie },
    }),
    200,
  );
  assert.equal(emptyTransfer.status, "empty");
  assert.equal(emptyTransfer.threads, 0);
  assert.equal(emptyTransfer.skills, 0);
  assert.equal(emptyTransfer.imported, 0);
  assert.equal(
    (await tutor(`/threads/${guestThread.id}`, "GET", guestWithCookie)).status,
    404,
  );
  const imported = await result(
    await tutor(`/threads/${guestThread.id}`, "GET", other),
  );
  assert.equal(imported.attachments[0].id, tutorFile.attachment.id);
  assert.equal(
    imported.messages.find((message) => message.quiz).quiz.id,
    tutorQuiz.id,
  );
  providerFinished = false;

  const { thread } = await result(
    await req("/threads", "POST", owner, { title: "Verification" }),
    201,
  );
  const id = thread.id;
  const run = (input) =>
    req(`/threads/${id}/runs`, "POST", owner, {
      id: crypto.randomUUID(),
      model: "deepseek",
      effort: "off",
      ...input,
    });
  const threadResult = () =>
    req("/threads/" + id).then((response) => result(response));
  const { skill } = await result(
    await req("/skills", "POST", owner, {
      name: "Memory aid",
      slug: "memory-aid",
      description: "",
      instructions: "Add a short mnemonic.",
    }),
    201,
  );
  const first = await readStream(
    await run({ text: "Explain bioavailability.", threadSkillIds: [skill.id] }),
    (event) => {
      if (event.event === "delta")
        assert.equal(
          providerFinished,
          false,
          "first answer delta precedes upstream completion",
        );
    },
  );
  const answer = first.find(({ event }) => event === "done").data.message;
  assert.equal(answer.text, main);
  assert.equal(answer.quizEligible, true);
  assert.equal(answer.usage.estimated, false);
  assert.equal(answer.usage.input, 22);
  assert.equal(
    answer.citations[0].href,
    "/api/finals/" +
      course +
      "/file/" +
      encodeURIComponent(document) +
      "#page=7",
  );
  assert.ok(
    first.some(({ event, data }) => event === "usage" && data.estimated),
  );
  assert.equal((await threadResult()).thread.threadSkillIds[0], skill.id);

  const quizEvents = await readStream(await run({ quizFromId: answer.id }));
  const quiz = quizEvents.find(({ event }) => event === "done").data.message
    .quiz;
  assert.equal(quiz.questions[0].answer, undefined);
  const attempts = `/threads/${id}/quizzes/${quiz.id}/attempts`;
  const { attempt } = await result(
    await req(attempts, "POST", owner, {
      answers: { [quiz.questions[0].id]: 0 },
    }),
  );
  assert.equal(attempt.score, 1);
  assert.match(attempt.results[0].source.excerpt, /systemic circulation/);
  assert.equal((await threadResult()).messages.at(-1).quiz.attempt.score, 1);

  const branch = await readStream(
    await run({
      editId: answer.parentId,
      text: "Explain oral bioavailability.",
    }),
  );
  const newAnswer = branch.find(({ event }) => event === "done").data.message;
  assert.notEqual(newAnswer.parentId, answer.parentId);
  const regenerated = await readStream(
    await run({ regenerateId: newAnswer.id }),
  );
  assert.equal(
    regenerated.find(({ event }) => event === "done").data.message.parentId,
    newAnswer.parentId,
  );
  const branched = await threadResult();
  assert.ok(
    branched.branches.some(({ id: branchId }) => branchId === answer.id),
  );
  assert.equal(branched.messages[0].text, "Explain oral bioavailability.");

  const stopId = crypto.randomUUID();
  const stopped = await readStream(
    await run({ id: stopId, text: "Stop after the first delta" }),
    async ({ event }) => {
      if (event === "delta")
        assert.equal(
          (await req(`/threads/${id}/runs/${stopId}`, "DELETE")).status,
          204,
        );
    },
  );
  assert.ok(stopped.some(({ event }) => event === "delta"));
  const partial = (await threadResult()).messages.at(-1);
  assert.equal(partial.status, "cancelled");
  assert.equal(partial.text, main);
  assert.equal(
    stopProviderFinished,
    false,
    "Stop ended the application stream before the upstream could complete",
  );

  const incomplete = await readStream(
    await run({ text: "Missing finish reason" }),
  );
  assert.ok(incomplete.some(({ event }) => event === "error"));
  assert.ok(!incomplete.some(({ event }) => event === "done"));
  const interrupted = (await threadResult()).messages.at(-1);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.text, "A partial answer.");

  assert.equal((await req(`/threads/${id}`, "GET", other)).status, 404);
  await result(
    await req(`/threads/${id}`, "PATCH", owner, { title: "Renamed" }),
  );
  assert.equal((await threadResult()).thread.title, "Renamed");
  assert.equal((await req(`/threads/${id}`, "DELETE", owner)).status, 204);

  const qwenCap = await result(
    await req("/models/probe", "POST", owner, { key: "qwen-flash" }),
  );
  assert.deepEqual(qwenCap.capability.media, ["image", "video"]);
  const minimaxCap = await result(
    await req("/models/probe", "POST", owner, { key: "minimax" }),
  );
  assert.deepEqual(minimaxCap.capability.media, ["image", "video"]);
  const glmCap = await result(
    await req("/models/probe", "POST", owner, { key: "glm" }),
  );
  assert.deepEqual(glmCap.capability.media, []);
  const { thread: handoffThread } = await result(
    await req("/threads", "POST", owner, { title: "Media handoff" }),
    201,
  );
  const clip = Buffer.from("000000186674797069736f35", "hex");
  const uploadedClip = await result(
    await worker.dispatchFetch(
      `${base}/threads/${handoffThread.id}/attachments?name=lecture.mp4&duration=12`,
      {
        method: "POST",
        headers: {
          ...csrf,
          "oai-authenticated-user-id": "owner",
          "oai-authenticated-user-email": "owner@test.invalid",
          "content-type": "video/mp4",
          "content-length": String(clip.length),
        },
        body: clip,
      },
    ),
    201,
  );
  const handoffEvents = await readStream(
    await req(`/threads/${handoffThread.id}/runs`, "POST", owner, {
      id: crypto.randomUUID(),
      model: "glm",
      effort: "low",
      text: "Summarize the video",
      attachmentIds: [uploadedClip.attachment.id],
    }),
  );
  assert.deepEqual(handoffModels, ["Qwen3.8 Flash Next", "Minimax M3.1"]);
  assert.ok(
    handoffEvents.some(
      ({ event, data }) =>
        event === "status" &&
        data.text === "Analyzing video with MiniMax M3.1 Flash…",
    ),
  );
  assert.ok(
    handoffEvents.some(
      ({ event, data }) =>
        event === "done" &&
        data.message.citations.some(({ href }) => href.endsWith("#t=5")),
    ),
  );
  assert.equal(
    (await req(`/threads/${handoffThread.id}`, "DELETE", owner)).status,
    204,
  );
  const { thread: long } = await result(
    await req("/threads", "POST", owner, { title: "Context boundary" }),
    201,
  );
  const addMessage = async (parent, n) => {
    const id = crypto.randomUUID();
    await db
      .prepare(
        "INSERT INTO chat_messages(id,thread_id,parent_id,role,created_at,text) VALUES(?,?,?,?,?,?)",
      )
      .bind(
        id,
        long.id,
        parent,
        n % 2 ? "assistant" : "user",
        n,
        "a".repeat(99_000),
      )
      .run();
    return id;
  };
  let head = null;
  for (let n = 0; n < 28; n++) head = await addMessage(head, n);
  const setHead = () =>
    req("/threads/" + long.id, "PATCH", owner, { headId: head });
  const runLong = async (text) =>
    readStream(
      await req(`/threads/${long.id}/runs`, "POST", owner, {
        id: crypto.randomUUID(),
        model: "deepseek",
        effort: "off",
        text,
      }),
    );
  await result(await setHead());
  const below = await runLong("Hello");
  assert.equal(
    below.find(({ event }) => event === "done").data.message.quizEligible,
    false,
  );
  assert.equal(compactions, 0, "the estimate below 800K does not compact");
  head = await addMessage(head, 28);
  await result(await setHead());
  const above = await runLong("Hello");
  assert.ok(
    above.some(
      ({ event, data }) =>
        event === "status" && data.text === "Older turns compacted",
    ),
  );
  assert.ok(compactions > 0, "the estimate above 800K compacts");
  const longResult = await result(await req(`/threads/${long.id}`));
  assert.ok(
    longResult.checkpoints.some(({ summary }) =>
      summary.includes("Bioavailability"),
    ),
  );
  await result(await req(`/threads/${long.id}`, "DELETE", owner), 204);
  console.log(
    "Course Tutor and private Chat worker checks passed (six-course scope, guest sync, follow-ups, gate, provider probes, live deltas, Stop, citations, branches, Skills, quizzes and usage).",
  );
} finally {
  await worker.dispose();
}
