import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const path = "http://localhost/api/finals/pharmacokinetics";
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
let requests = 0;
let usedEvidence;
let replies = [];
const started = Promise.withResolvers();
const release = Promise.withResolvers();
const grounded = ({ id, text }) => ({
  status: "grounded",
  blocks: [
    {
      text: "Fixture response grounded in the course excerpt.",
      citations: [{ id, quote: text.slice(0, 55).trim() }],
    },
  ],
});
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "finals-model-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    STUDY_AI_API_KEY: "fixture-token",
    GUIDED_LEARNING_TEXT_ALTERNATE: "fixture-alternate",
    FINALS_MAINTENANCE: "true",
    GUIDED_LEARNING_OWNER_ID: "fixture-owner",
  },
  async outboundService(request) {
    assert.equal(request.url, "https://litellm.lib.ou.edu/v1/chat/completions");
    const { messages, model } = await request.json();
    const context = JSON.parse(messages[1].content);
    usedEvidence = context.evidence[0];
    assert.ok(usedEvidence.text.length > 20);
    requests++;
    const expected = replies.shift();
    assert.ok(expected, "Unexpected upstream request");
    const reply = await expected(context, model, messages[0].content);
    if (reply instanceof Response) return reply;
    const content = typeof reply === "string" ? reply : JSON.stringify(reply);
    return Response.json({
      choices: [{ message: { content }, finish_reason: "stop" }],
    });
  },
});

try {
  const db = await worker.getD1Database("DB");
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
  const headers = {
    "Content-Type": "application/json",
    "oai-authenticated-user-id": "fixture",
    "oai-authenticated-user-email": "fixture@sites.test",
  };
  const post = (payload) =>
    worker.dispatchFetch(path, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
  const turn = (mode, overrides = {}) => ({
    action: "send",
    chatId: crypto.randomUUID(),
    turnId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    mode,
    text: "What is vancomycin AUC?",
    ...overrides,
  });
  const send = async (input) => {
    const response = await post(input);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const { chat } = JSON.parse(text.trim().split("\n").at(-1));
    assert.ok(chat, text);
    return chat.messages.at(-1);
  };
  replies = [
    (_, model) => {
      assert.notEqual(model, "fixture-alternate");
      return "Malformed completion [S1]";
    },
    ({ evidence }, model) => {
      assert.equal(model, "fixture-alternate");
      return grounded(evidence[0]);
    },
  ];
  const reply = await send(turn("ask"));
  assert.equal(reply.status, "grounded");
  assert.equal(reply.citations[0].text, usedEvidence.text);
  assert.ok(usedEvidence.text.includes(reply.citations[0].quote));
  assert.match(reply.text, /\[S1\]/);
  assert.equal(replies.length, 0);

  replies = [
    ({ evidence }, _model, system) => {
      assert.match(system, /quote itself will be displayed as the answer/);
      const response = grounded(evidence[0]);
      response.blocks[0].text =
        "This contradictory prose must not be displayed.";
      return response;
    },
  ];
  const exact = await send(
    turn("ask", { text: "How do the slides define vancomycin AUC?" }),
  );
  assert.equal(exact.blocks[0].text, exact.citations[0].quote);
  assert.doesNotMatch(exact.text, /contradictory prose/);

  const badQuote = ({ evidence }) => ({
    status: "grounded",
    blocks: [
      {
        text: "Plausible text with a false quote.",
        citations: [
          {
            id: evidence[0].id,
            quote: "A phrase absent from the packed excerpt.",
          },
        ],
      },
    ],
  });
  replies = [badQuote, badQuote];
  const fallback = await send(turn("hint"));
  assert.equal(fallback.status, "unavailable");
  assert.ok(fallback.citations.length);
  assert.equal(fallback.citations[0].quote, undefined);
  assert.equal(replies.length, 0);

  const clarification = turn("ask", {
    text: "What is vancomycin AUC if its clearance is missing?",
  });
  replies = [
    () => ({ status: "clarify", question: "What is the clearance in L/h?" }),
  ];
  assert.equal((await send(clarification)).status, "clarify");
  const followUp = turn("ask", {
    chatId: clarification.chatId,
    text: "10 L/hour",
  });
  replies = [
    ({ question, recent, evidence }) => {
      assert.equal(question, "10 L/hour");
      assert.deepEqual(
        recent.map((entry) => entry[1]),
        [clarification.text, "What is the clearance in L/h?"],
      );
      return grounded(evidence[0]);
    },
  ];
  assert.equal((await send(followUp)).status, "grounded");

  const congested = turn("ask");
  replies = [
    () =>
      Response.json(
        { error: { code: "rate_limit", message: "Synthetic 429" } },
        {
          status: 429,
          headers: { "Retry-After": "1" },
        },
      ),
  ];
  const busy = await send(congested);
  assert.equal(busy.status, "unavailable");
  assert.equal(busy.retryable, true);
  assert.ok(busy.retryAt > Date.now());
  const priorRequests = requests;
  assert.deepEqual(
    await send({ ...congested, runId: crypto.randomUUID() }),
    busy,
  );
  assert.equal(requests, priorRequests);
  const outsideCourse = await send(
    turn("ask", {
      text: "What is my patient's current vancomycin concentration in the hospital chart?",
    }),
  );
  assert.equal(outsideCourse.status, "unsupported");
  assert.match(outsideCourse.text, /cannot provide live patient/);
  assert.equal(requests, priorRequests);
  replies = [({ evidence }) => grounded(evidence[0])];
  assert.equal(
    (await send(turn("ask", { chatId: congested.chatId }))).status,
    "grounded",
  );

  const stopped = turn("ask");
  replies = [
    async ({ evidence }) => {
      started.resolve();
      await release.promise;
      return grounded(evidence[0]);
    },
  ];
  const pending = await post(stopped);
  await started.promise;
  const stop = await post({
    action: "stop",
    chatId: stopped.chatId,
    runId: stopped.runId,
  });
  assert.equal(stop.status, 200);
  release.resolve();
  const outcome = JSON.parse((await pending.text()).trim().split("\n").at(-1));
  assert.match(outcome.error, /stopped/i);
  const chat = await worker.dispatchFetch(
    path + "?view=chat&id=" + stopped.chatId,
    { headers },
  );
  assert.deepEqual((await chat.json()).messages, []);
  assert.equal(replies.length, 0);
  assert.equal(requests, 10);
  const owner = { ...headers, "oai-authenticated-user-id": "fixture-owner" };
  const probe = (profile, probeHeaders) =>
    worker.dispatchFetch(
      "http://localhost/api/finals-admin?course=pharmacokinetics&action=probe&profile=" +
        profile,
      { method: "POST", headers: probeHeaders },
    );
  assert.equal((await probe("alternate", headers)).status, 403);
  assert.equal((await probe("invalid", owner)).status, 400);
  replies = [
    ({ evidence }, model) => {
      assert.notEqual(model, "fixture-alternate");
      return grounded(evidence[0]);
    },
    ({ evidence }, model) => {
      assert.equal(model, "fixture-alternate");
      return grounded(evidence[0]);
    },
  ];
  for (const profile of ["primary", "alternate"]) {
    const diagnostic = await probe(profile, owner);
    assert.equal(diagnostic.status, 200, await diagnostic.clone().text());
    assert.equal((await diagnostic.json()).status, "grounded");
  }
  assert.equal(requests, 12);
  assert.equal(replies.length, 0);
  console.log(
    "Mocked Worker verified Tutor quotes, alternate fallback, clarification, retry idempotence, cooldown metadata and Stop.",
  );
} finally {
  release.resolve();
  await worker.dispose();
}
