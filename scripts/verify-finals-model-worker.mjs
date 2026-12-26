import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const path = "http://localhost/api/finals/pharmacokinetics";
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
let requests = 0;
let usedEvidence;
let replies = [];
const grounded = ({ id, text }) => ({ status: "grounded", blocks: [
  { text: "Fixture response grounded in the course excerpt.", citations: [{ id, quote: text.slice(0, 55).trim() }] },
] });
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "finals-model-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    STUDY_AI_API_KEY: "fixture-token", GUIDED_LEARNING_TEXT_ALTERNATE: "fixture-alternate",
    FINALS_MAINTENANCE: "true", GUIDED_LEARNING_OWNER_ID: "fixture-owner",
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
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  },
});

try {
  const db = await worker.getD1Database("DB");
  for (const migration of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_").sort()) {
    const sql = await readFile(new URL("../drizzle/" + migration, import.meta.url), "utf8");
    await db.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean).map((part) => db.prepare(part)));
  }
  const headers = { "Content-Type": "application/json", "oai-authenticated-user-id": "fixture", "oai-authenticated-user-email": "fixture@sites.test" };
  const owner = { ...headers, "oai-authenticated-user-id": "fixture-owner" };
  const probe = (profile, probeHeaders = owner) => worker.dispatchFetch(
    "http://localhost/api/finals-admin?course=pharmacokinetics&action=probe" + (profile ? "&profile=" + profile : ""),
    { method: "POST", headers: probeHeaders });

  assert.equal((await probe("alternate", headers)).status, 403);
  assert.equal((await probe("invalid", owner)).status, 400);

  replies = [
    (_, model) => { assert.notEqual(model, "fixture-alternate"); return "Malformed completion [S1]"; },
    ({ evidence }, model) => { assert.equal(model, "fixture-alternate"); return grounded(evidence[0]); },
  ];
  const fallback = await probe(undefined);
  assert.equal(fallback.status, 200, await fallback.clone().text());
  const fallbackReply = await fallback.json();
  assert.equal(fallbackReply.status, "grounded");
  assert.equal(fallbackReply.citations[0].text, usedEvidence.text);
  assert.ok(usedEvidence.text.includes(fallbackReply.citations[0].quote));
  assert.equal(replies.length, 0);

  replies = [
    ({ evidence }, model) => { assert.notEqual(model, "fixture-alternate"); return grounded(evidence[0]); },
    ({ evidence }, model) => { assert.equal(model, "fixture-alternate"); return grounded(evidence[0]); },
  ];
  for (const profile of ["primary", "alternate"]) {
    const diagnostic = await probe(profile);
    assert.equal(diagnostic.status, 200, await diagnostic.clone().text());
    assert.equal((await diagnostic.json()).status, "grounded");
  }
  assert.equal(requests, 4);
  assert.equal(replies.length, 0);
  // The legacy course chat endpoint remains available for archived conversations.
  const chats = await worker.dispatchFetch(path + "?view=chats", { headers });
  assert.equal(chats.status, 200);
  const chatList = await chats.json();
  assert.ok(Array.isArray(chatList.chats));
  assert.equal(typeof chatList.available, "boolean");
  console.log("Mocked Worker verified primary/alternate diagnostics, grounded citation validation, and read-only chat archive access.");
} finally {
  await worker.dispose();
}
