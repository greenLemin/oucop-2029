import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const course = "pharmacokinetics";
const path = "http://localhost/api/finals/" + course;
const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const bindings = {
  STUDY_AI_API_KEY: "fixture-token",
  FINALS_OWNER_ASK: "true",
  GUIDED_LEARNING_OWNER_ID: "fixture-owner",
  GUIDED_LEARNING_OWNER_EMAIL: "owner@sites.test",
};
const expected = [];
const options = {
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "owner-ask-fixture" },
  r2Buckets: ["BUCKET"],
  bindings,
  async outboundService(request) {
    assert.equal(request.url, "https://litellm.lib.ou.edu/v1/chat/completions");
    const { messages } = await request.json();
    const complete = expected.shift();
    assert.ok(complete, "Unexpected provider call");
    const reply = await complete(
      JSON.parse(messages[1].content),
      messages[0].content,
    );
    return Response.json({
      choices: [
        { message: { content: JSON.stringify(reply) }, finish_reason: "stop" },
      ],
    });
  },
};

const worker = new Miniflare(options);
const owner = {
  "Content-Type": "application/json",
  "oai-authenticated-user-id": "fixture-owner",
  "oai-authenticated-user-email": "owner@sites.test",
};
const other = { ...owner, "oai-authenticated-user-id": "other-user" };
const anonymous = {
  "Content-Type": "application/json",
  Origin: "http://localhost",
};
const post = (payload, headers = owner, url = path) =>
  worker.dispatchFetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
const turn = (text, chatId = crypto.randomUUID()) => ({
  action: "send",
  chatId,
  turnId: crypto.randomUUID(),
  runId: crypto.randomUUID(),
  mode: "ask",
  text,
});
async function outcome(response) {
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return JSON.parse(body.trim().split("\n").at(-1));
}
async function send(input, headers) {
  const result = await outcome(await post(input, headers));
  assert.ok(result.chat, JSON.stringify(result));
  return result.chat.messages.at(-1);
}

const fact = "Vancomycin AUC is the area under the concentration-time curve.";
const grounded = ({ evidence }) => {
  const source = evidence.find(({ text }) => text.includes(fact));
  assert.ok(source, "The requested course passage was supplied");
  return {
    basis: "course",
    text: fact,
    citations: [{ id: source.id, quote: fact }],
  };
};
const general = {
  basis: "general",
  text: "The capital of Vermont is Montpelier.",
};
const hash = (value) => createHash("sha256").update(value).digest("hex");

try {
  const db = await worker.getD1Database("DB");
  const migrations = (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_")
    .sort();
  for (const migration of migrations) {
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
  const bucket = await worker.getR2Bucket("BUCKET");
  const catalog = JSON.parse(
    await readFile(
      new URL("../data/" + course + ".json", import.meta.url),
      "utf8",
    ),
  );
  const documents = catalog.documents.map(({ id, sha256, pages }) => ({
    id,
    sha256,
    pages,
  }));
  const manifest = hash(
    JSON.stringify(
      [...documents]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(({ id, sha256, pages }) => [id, sha256, pages]),
    ),
  );
  const corpusKey = "finals-index/" + course + "/corpus.json";
  const seed = () =>
    bucket.put(
      corpusKey,
      JSON.stringify({
        course,
        documents,
        pages: [
          { documentId: "l1-slides", page: 3, purpose: "teaching", text: fact },
          {
            documentId: "l2-slides",
            page: 3,
            purpose: "teaching",
            text:
              "Another document contains this irrelevant distractor. " + fact,
          },
        ],
      }),
      { customMetadata: { manifest, revision: "owner-ask-test-v1" } },
    );

  const tutorUrl = "http://localhost/courses/" + course + "?view=tutor";
  const workspace = async (headers) => {
    const response = await worker.dispatchFetch(tutorUrl, { headers });
    assert.equal(response.status, 200);
    return response.text();
  };
  // The shared course Tutor now renders for every role. The archived Ask
  // endpoint still enforces its original role and flag for saved chats.
  const ownerTutor = await workspace(owner);
  assert.match(ownerTutor, /chat-topbar-title[^>]*>Tutor/);
  assert.doesNotMatch(ownerTutor, /data-owner-chat="true"/);
  assert.doesNotMatch(await workspace(other), /data-owner-chat="true"/);
  assert.doesNotMatch(await workspace(anonymous), /data-owner-chat="true"/);

  assert.equal(
    (await post(turn("What is vancomycin AUC?"), anonymous)).status,
    401,
  );
  assert.equal(
    (await send(turn("What is vancomycin AUC?"))).status,
    "unavailable",
    "Missing current corpus is an outage",
  );
  await seed();

  expected.push((context) => {
    assert.match(context.task, /^Answer only what the student asks/);
    const block = grounded(context);
    return { status: "grounded", blocks: [block] };
  });
  assert.equal(
    (await send(turn("What is vancomycin AUC?"), other)).basis,
    undefined,
  );

  expected.push((context) => {
    assert.equal(context.courseOnly, true);
    assert.deepEqual(
      context.evidence.map(({ page }) => page),
      ["Lecture 1 - Vancomycin Slides · p. 3"],
    );
    return { status: "answer", blocks: [grounded(context)] };
  });
  const first = turn("According to Lecture 1 page 3, what is vancomycin AUC?");
  const answer = await send(first);
  assert.equal(answer.basis, "course");
  assert.equal(answer.citations[0].source.page, 3);
  assert.equal(answer.citations[0].source.documentId, "l1-slides");

  expected.push(
    (context, system) => {
      assert.match(system, /standalone search query/);
      assert.equal(context.recent[0][1], first.text);
      return { query: "renal exposure in plain language" };
    },
    (context) => {
      assert.equal(context.searchQuery, "renal exposure in plain language");
      assert.deepEqual(
        context.evidence.map(({ page }) => page),
        ["Lecture 1 - Vancomycin Slides · p. 3"],
        "A dependent follow-up can recover the last cited physical page even when its search terms miss",
      );
      assert.equal(context.courseOnly, true);
      return { status: "answer", blocks: [grounded(context)] };
    },
  );
  const second = turn(
    "Can you explain that and tell me the capital of Vermont?",
    first.chatId,
  );
  const mixed = await send(second);
  assert.equal(mixed.basis, "course");
  assert.deepEqual(
    mixed.blocks.map(({ basis }) => basis),
    ["course"],
  );
  assert.equal(mixed.citations.length, 1);
  const chatUrl = path + "?view=chat&id=" + first.chatId;
  assert.equal(
    (await worker.dispatchFetch(chatUrl, { headers: other })).status,
    404,
  );
  const saved = await worker.dispatchFetch(chatUrl, { headers: owner });
  assert.deepEqual((await saved.json()).messages.at(-1), mixed);
  assert.deepEqual(
    await send({ ...second, runId: crypto.randomUUID() }),
    mixed,
    "A repeated turn ID reuses the stored reply",
  );

  // Preserve the general/mixed provenance checks in a course without final-only scope.
  const openCourse = "public-health-policy";
  const openCatalog = JSON.parse(
    await readFile(
      new URL("../data/" + openCourse + ".json", import.meta.url),
      "utf8",
    ),
  );
  const teaching = openCatalog.documents.find((d) => d.kind === "slide");
  const openManifest = hash(
    JSON.stringify(
      [...openCatalog.documents]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((d) => [d.id, d.sha256, d.pages]),
    ),
  );
  await bucket.put(
    "finals-index/" + openCourse + "/corpus.json",
    JSON.stringify({
      course: openCourse,
      documents: openCatalog.documents,
      pages: [
        { documentId: teaching.id, page: 3, purpose: "teaching", text: fact },
      ],
    }),
    { customMetadata: { manifest: openManifest, revision: "unscoped-v1" } },
  );
  const unscoped = async (text) =>
    (
      await outcome(
        await post(
          turn(text),
          owner,
          "http://localhost/api/finals/" + openCourse,
        ),
      )
    ).chat.messages.at(-1);
  expected.push((context) => ({
    status: "answer",
    blocks: [grounded(context), general],
  }));
  const combined = await unscoped(
    "What is vancomycin AUC and the capital of Vermont?",
  );
  assert.equal(combined.basis, "mixed");
  assert.deepEqual(
    combined.blocks.map((b) => b.basis),
    ["course", "general"],
  );
  assert.equal(combined.citations.length, 1);
  expected.push(() => ({ status: "answer", blocks: [general] }));
  const outside = await unscoped("What is the capital of Vermont?");
  assert.equal(outside.basis, "general");
  assert.deepEqual(outside.citations, []);

  const inventedQuote = (context) => ({
    status: "answer",
    blocks: [
      {
        ...grounded(context),
        citations: [
          {
            id: context.evidence[0].id,
            quote: "This invented quotation is not in the document.",
          },
        ],
      },
    ],
  });
  expected.push(inventedQuote, (context, system) => {
    assert.match(system, /previous output failed validation/);
    return { status: "answer", blocks: [grounded(context)] };
  });
  assert.equal((await send(turn("Explain vancomycin AUC"))).basis, "course");
  expected.push(inventedQuote, inventedQuote);
  const rejected = await send(turn("Explain vancomycin AUC"));
  assert.equal(rejected.status, "unavailable");
  assert.equal(rejected.citations, undefined);

  const absent = await send(
    turn("According to Lecture 999, what is vancomycin AUC?"),
  );
  assert.equal(absent.status, "unsupported");

  expected.push((context) => {
    assert.deepEqual(context.evidence, []);
    return {
      status: "answer",
      blocks: [
        { basis: "conversation", text: "Hi. What would you like to study?" },
      ],
    };
  });
  assert.equal((await send(turn("Hello!"))).basis, "conversation");

  const boundary = Promise.withResolvers();
  const finish = Promise.withResolvers();
  expected.push(async (context) => {
    boundary.resolve();
    await finish.promise;
    return { status: "answer", blocks: [grounded(context)] };
  });
  const stopped = turn("Explain vancomycin AUC");
  const pending = await post(stopped);
  await boundary.promise;
  try {
    assert.equal(
      (
        await post({
          action: "stop",
          chatId: stopped.chatId,
          runId: stopped.runId,
        })
      ).status,
      200,
    );
  } finally {
    finish.resolve();
  }
  assert.match((await outcome(pending)).error, /stopped/i);

  await worker.setOptions({
    ...options,
    bindings: { ...bindings, FINALS_OWNER_ASK: "false" },
  });
  assert.doesNotMatch(await workspace(owner), /data-owner-chat="true"/);
  expected.push((context) => {
    assert.match(context.task, /^Answer only what the student asks/);
    return { status: "grounded", blocks: [grounded(context)] };
  });
  assert.equal((await send(turn("What is vancomycin AUC?"))).basis, undefined);
  assert.equal(expected.length, 0);
  console.log(
    "Owner Ask verified: exact-ID gate, flag-off rollback, corpus outage, targeted PDF citation, follow-up, mixed/general provenance, invalid citations, saved history, idempotence, and Stop.",
  );
} finally {
  await worker.dispose();
}
