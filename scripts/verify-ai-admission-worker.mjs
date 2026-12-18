import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
let providerCalls = 0;
let inFlight = 0;
let maxConcurrent = 0;
let database;
const corpora = new Map();
async function seedSupabaseCorpus(course, extraPages = []) {
  const data = JSON.parse(await readFile(new URL(`../data/${course}.json`, import.meta.url), "utf8"));
  const documents = data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })).sort((a, b) => a.id.localeCompare(b.id));
  const manifest = createHash("sha256").update(JSON.stringify(documents.map(({ id, sha256, pages }) => [id, sha256, pages]))).digest("hex");
  const objective = data.objectives[0];
  const byKey = new Map();
  const pinned = objective.evidencePages[0];
  byKey.set(`${pinned.documentId}:${pinned.page}`, {
    documentId: pinned.documentId,
    page: pinned.page,
    purpose: "teaching",
    text: "The blue classroom card is the marked reference. " + objective.title,
  });
  for (const page of extraPages) {
    byKey.set(`${page.documentId}:${page.page}`, page);
  }
  const pages = [];
  for (const doc of documents) {
    for (let p = 1; p <= doc.pages; p++) {
      pages.push(byKey.get(`${doc.id}:${p}`) ?? {
        documentId: doc.id,
        page: p,
        purpose: "noncontent",
        text: "",
      });
    }
  }
  corpora.set(course, { manifest, revision: "admission-fixture", documents, pages });
  return { data, objective };
}
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "ai-admission-fixture" },
  r2Buckets: { COURSE_PDFS: "ai-admission-pdfs" },
  bindings: {
    SUPABASE_URL: "https://supabase.test",
    SUPABASE_SECRET_KEY: "fixture-supabase-secret",
    OU_LITELLM_BASE_URL: "https://litellm.test/v1",
    OU_LITELLM_API_KEY: "fixture-token",
    FINALS_GUEST_SIGNING_KEY: "fixture-guest-signing-key",
    FINALS_RATE_LIMIT_KEY: "fixture-rate-limit-key",
    GUIDED_LEARNING_TEXT_MODEL: "fixture-model",
    FINALS_AI_ALTERNATE_ENABLED: "false",
    FINALS_AI_USER_PER_MINUTE: "1",
    FINALS_AI_USER_CONCURRENT: "5",
    FINALS_AI_GLOBAL_PER_MINUTE: "100",
  },
  async outboundService(request) {
    const url = new URL(request.url);
    if (url.hostname === "supabase.test") {
      if (url.pathname === "/auth/v1/user") {
        const auth = request.headers.get("authorization") ?? "";
        if (auth === "Bearer admission-student-token") {
          return Response.json({
            id: "admission-student",
            email: "admission-student@sites.test",
            email_confirmed_at: "2026-01-01T00:00:00Z",
            app_metadata: {},
          });
        }
        return Response.json({ message: "Unauthorized" }, { status: 401 });
      }
      if (url.pathname === "/rest/v1/courses") {
        const id = url.searchParams.get("id")?.replace(/^eq\./, "");
        const entry = id ? corpora.get(id) : undefined;
        const single = (request.headers.get("accept") ?? "").includes("application/vnd.pgrst.object+json");
        if (!entry) return single ? new Response(null, { status: 406 }) : Response.json([]);
        const row = { manifest: entry.manifest, revision: entry.revision };
        return Response.json(single ? row : [row]);
      }
      if (url.pathname === "/rest/v1/documents") {
        const course = url.searchParams.get("course")?.replace(/^eq\./, "");
        return Response.json(course && corpora.has(course) ? corpora.get(course).documents : []);
      }
      if (url.pathname === "/rest/v1/pages") {
        const course = url.searchParams.get("course")?.replace(/^eq\./, "");
        const all = course && corpora.has(course) ? corpora.get(course).pages : [];
        const offset = url.searchParams.get("offset");
        const limit = url.searchParams.get("limit");
        if (offset !== null || limit !== null) {
          const start = Number(offset ?? 0);
          const count = limit !== null ? Number(limit) : all.length;
          return Response.json(all.slice(start, start + count));
        }
        const range = request.headers.get("range");
        if (range && /^\d+-\d+$/.test(range)) {
          const [start, end] = range.split("-").map(Number);
          return Response.json(all.slice(start, end + 1));
        }
        return Response.json(all);
      }
      if (url.pathname === "/rest/v1/rpc/study_batch") {
        const { statements } = await request.json();
        const prepared = statements.map((stmt) => {
          const bound = [];
          const sql = stmt.query.replace(/\(\$1->>?(\d+)\)(?:::bigint)?/g, (_, idx) => {
            bound.push(stmt.args[Number(idx)]);
            return "?";
          });
          return database.prepare(sql).bind(...bound);
        });
        const results = await database.batch(prepared);
        return Response.json(results.map((r) => ({
          results: r.results ?? [],
          meta: { changes: r.meta?.changes ?? 0 },
          success: true,
        })));
      }
      if (url.pathname === "/rest/v1/rpc/hybrid_search") {
        return Response.json([]);
      }
      return Response.json({ message: "Not found" }, { status: 404 });
    }
    if (url.pathname.endsWith("/embeddings")) {
      return Response.json({ error: { message: "embeddings disabled in fixture" } }, { status: 503 });
    }
    providerCalls++;
    const { messages, stream } = await request.json();
    const input = JSON.parse(messages[1].content);
    if (!stream) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 120));
        const source = input.evidence[0];
        const output = {
          status: "grounded",
          title: "Fixture explanation",
          blocks: [{
            text: "The course material explains this question.",
            citations: [{ id: source.id, quote: source.text.slice(0, 60) }],
          }],
        };
        return Response.json({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: "stop" }] });
      } finally {
        inFlight--;
      }
    }
    const output = input.task?.startsWith("Write ")
      ? { items: [{ stem: "Which classroom card is the marked reference?", options: [
        "Blue classroom card", "Red classroom card", "Green classroom card", "Purple classroom card",
      ], answer: 0, citation: input.evidence[0][0] }] }
      : { items: [{ i: 0, decision: "verified", answer: "A", confidence: 0.99,
        rationale: "The foundational concept has one unambiguous correct answer.", }] };
    const content = JSON.stringify(output);
    return new Response(
      `data: ${JSON.stringify({ id: "admission-fixture", choices: [{ delta: { content }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ id: "admission-fixture", choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } },
    );
  },
});

// Seed a teaching page so a cold Worker makes a provider call.
const endpoint = "http://localhost/api/finals/pharmaceutical-care-i-health-module/custom-exams";
const headers = {
  "Content-Type": "application/json",
  Cookie: "oucop_access=admission-student-token",
};
const post = async (payload) => {
  const response = await worker.dispatchFetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload) });
  const text = await response.text();
  return { response, text, body: text ? JSON.parse(text) : undefined };
};

try {
  database = await worker.getD1Database("DB");
  for (const migration of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_").sort()) {
    const sql = await readFile(new URL("../drizzle/" + migration, import.meta.url), "utf8");
    await database.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean).map((part) => database.prepare(part)));
  }
  const { objective: healthObjective } = await seedSupabaseCorpus("pharmaceutical-care-i-health-module");
  const selected = healthObjective.id;
  const id = crypto.randomUUID();
  const created = await post({
    action: "create", id, title: "Admission fixture",
    settings: { total: 1, multipleChoice: 1, calculations: 0, mode: "study", focus: { kind: "objectives",ids:[selected] } },
  });
  assert.equal(created.response.status, 201, created.text);
  const proposal = await post({ action: "advance", id, revision: created.body.revision });
  assert.equal(proposal.response.status, 200, proposal.text);
  assert.equal(providerCalls, 1, proposal.text);
  const admitted = await database.prepare("SELECT COUNT(*) AS total FROM finals_ai_admissions").first();
  assert.ok(admitted.total >= 1, "an allowed provider call must persist its admission window");
  const userScope = await database.prepare(`SELECT scope_key,window_start,expires_at FROM finals_ai_admissions
    WHERE scope_key LIKE 'user:%' LIMIT 1`).first();
  assert.ok(userScope, "the admitted provider call must include a per-user scope");
  await database.batch(Array.from({ length: 200 }, () =>
    database.prepare(`INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at)
      VALUES (?,?,?,?)`).bind(crypto.randomUUID(), userScope.scope_key, userScope.window_start, userScope.expires_at)));
  const denied = await post({ action: "advance", id, revision: proposal.body.revision });
  assert.equal(denied.response.status, 429, denied.text);
  assert.match(denied.response.headers.get("retry-after") ?? "", /^\d+$/);
  assert.equal(providerCalls, 1, "Denied admission must happen before the provider request");
  const audit = await database.prepare("SELECT COUNT(*) AS total FROM finals_ai_calls").first();
  assert.equal(audit.total, 1, "Denied provider admission must not create a usage row");

  // Anonymous guest session bootstrap and cookie-less concurrency throttling checks.
  const guestCourse = "public-health-policy";
  const guestRaw = JSON.parse(await readFile(new URL(`../data/${guestCourse}.json`, import.meta.url), "utf8"));
  const premade = guestRaw.exams.V1[0];
  await seedSupabaseCorpus(guestCourse, [{ ...premade.sources[0], purpose: "teaching", text: premade.rationale }]);

  const guestUrl = `http://localhost/api/finals/${guestCourse}/guest-ai`;
  const bootstrapCookie = async () => {
    const res = await worker.dispatchFetch(guestUrl, { headers: { Origin: "http://localhost" } });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("Set-Cookie");
    assert.match(setCookie ?? "", /^p2_finals_guest=v2\..*HttpOnly; Secure; SameSite=Strict/);
    return setCookie.split(";")[0];
  };
  const guestCookie1 = await bootstrapCookie();
  const guestCookie2 = await bootstrapCookie();

  const sendExplain = async (cookie, clientIp) => {
    const response = await worker.dispatchFetch(guestUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        ...(cookie ? { Cookie: cookie } : {}),
        ...(clientIp !== undefined ? { "cf-connecting-ip": clientIp } : {}),
      },
      body: JSON.stringify({
        action: "tutor",
        mode: "explain",
        text: "Explain why",
        explanation: { version: "V1", qid: premade.id, mode: "exam", submitted: true, checked: false, answer: "A" },
      }),
    });
    const text = await response.text();
    return { status: response.status, text };
  };

  // Control: 2 concurrent requests WITH same bootstrapped cookie -> [200, 429], maxConcurrent=1
  maxConcurrent = 0;
  const control = await Promise.all([
    sendExplain(guestCookie1, "198.51.100.10"),
    sendExplain(guestCookie1, "198.51.100.10"),
  ]);
  assert.deepEqual(control.map((r) => r.status).sort((a, b) => a - b), [200, 429], JSON.stringify(control));
  assert.equal(maxConcurrent, 1, "same guest cookie must not exceed FINALS_AI_ANON_CONCURRENT=1");

  // Bypass test: 2 concurrent requests from same cf-connecting-ip WITHOUT cookie -> [200, 429], maxConcurrent=1
  maxConcurrent = 0;
  const bypass = await Promise.all([
    sendExplain(null, "198.51.100.10"),
    sendExplain(null, "198.51.100.10"),
  ]);
  assert.deepEqual(bypass.map((r) => r.status).sort((a, b) => a - b), [200, 429], JSON.stringify(bypass));
  assert.equal(maxConcurrent, 1, "cookie-less concurrent requests from same IP must not exceed maxConcurrent=1");
  const unseededIpScope = await database.prepare(
    "SELECT scope_key FROM finals_ai_admissions WHERE scope_key LIKE 'anon-unseeded-ip:%' LIMIT 1",
  ).first();
  assert.ok(unseededIpScope, "cookie-less request with clientIp must record anon-unseeded-ip scope");

  // Fallback test: 2 concurrent requests WITHOUT cookie and WITHOUT cf-connecting-ip -> [200, 429], maxConcurrent=1
  maxConcurrent = 0;
  const bypassNoIp = await Promise.all([
    sendExplain(null, undefined),
    sendExplain(null, undefined),
  ]);
  assert.deepEqual(bypassNoIp.map((r) => r.status).sort((a, b) => a - b), [200, 429], JSON.stringify(bypassNoIp));
  assert.equal(maxConcurrent, 1, "cookie-less concurrent requests without clientIp must not exceed maxConcurrent=1");
  const unseededScope = await database.prepare(
    "SELECT scope_key FROM finals_ai_admissions WHERE scope_key='anon-unseeded-global' OR scope_key LIKE 'anon-unseeded-ip:%' LIMIT 1",
  ).first();
  assert.ok(unseededScope, "cookie-less request without clientIp must record an anon-unseeded scope");

  // Shared campus NAT: 2 distinct bootstrapped browsers behind the same IP both succeed concurrently.
  maxConcurrent = 0;
  const campusNat = await Promise.all([
    sendExplain(guestCookie1, "198.51.100.10"),
    sendExplain(guestCookie2, "198.51.100.10"),
  ]);
  assert.deepEqual(campusNat.map((r) => r.status).sort((a, b) => a - b), [200, 200], JSON.stringify(campusNat));
  assert.equal(maxConcurrent, 2, "distinct bootstrapped guest sessions behind shared NAT should run concurrently");

  console.log("AI admission verified atomic per-user limiting, Retry-After, zero provider/audit writes after denial, and cookie-less anonymous throttling.");
} finally {
  await worker.dispose();
}
