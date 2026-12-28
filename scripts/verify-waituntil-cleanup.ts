import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import {
  getSupabaseAbortContext,
  runWithExecutionContext,
  runWithRequestSignal,
  runWithWaitUntil,
  settleCleanup,
  waitUntil,
  withCleanupTimeout,
} from "../lib/worker-context";

async function verifyWorkerContextUnit() {
  // 1. Safe no-op outside Worker request context (CLI fallback).
  const direct = await waitUntil(Promise.resolve("cli-ok"));
  assert.equal(direct, "cli-ok");

  // 2. Request-scoped AsyncLocalStorage propagation across detached async work.
  const registered: Promise<unknown>[] = [];
  let detachedFinished = false;
  await runWithWaitUntil(
    (p) => registered.push(p),
    async () => {
      const detached = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        detachedFinished = true;
      })();
      waitUntil(detached);
    },
  );
  assert.equal(registered.length, 1, "waitUntil must register detached promise");
  assert.equal(detachedFinished, false, "detached work continues after handler returns");
  await Promise.all(registered);
  assert.equal(detachedFinished, true, "registered waitUntil promise must settle");

  // 3. runWithExecutionContext forwards to ctx.waitUntil and handles undefined ctx safely.
  const ctxPromises: Promise<unknown>[] = [];
  runWithExecutionContext(
    { waitUntil: (p) => ctxPromises.push(p) },
    () => {
      void waitUntil(Promise.reject(new Error("swallowed-in-waituntil"))).catch(() => {});
    },
  );
  assert.equal(ctxPromises.length, 1);
  await Promise.all(ctxPromises);
  assert.equal(
    runWithExecutionContext(undefined, () => "no-ctx-ok"),
    "no-ctx-ok",
  );

  // 4. withCleanupTimeout bounds hanging promises and swallows cleanup errors.
  const startedAt = Date.now();
  const timedOut = await withCleanupTimeout(new Promise(() => {}), 80);
  const elapsed = Date.now() - startedAt;
  assert.equal(timedOut, undefined);
  assert.ok(elapsed >= 60 && elapsed < 500, `expected bounded timeout, got ${elapsed}ms`);
  assert.equal(
    await withCleanupTimeout(Promise.reject(new Error("boom")), 200),
    undefined,
  );
  assert.equal(await withCleanupTimeout(Promise.resolve(42), 200), 42);

  // 5. settleCleanup registers the raw cleanup promise with waitUntil while
  // bounding only the response-path await. The timeout wrapper itself must not
  // be what ctx.waitUntil tracks, or background RPC cleanup could be cut off.
  const cleanupPromises: Promise<unknown>[] = [];
  let resolveCleanup!: () => void;
  let cleanupFinished = false;
  const rawCleanup = new Promise<void>((resolve) => {
    resolveCleanup = () => {
      cleanupFinished = true;
      resolve();
    };
  });
  await runWithWaitUntil(
    (p) => cleanupPromises.push(p),
    async () => {
      const result = await settleCleanup(rawCleanup, 25);
      assert.equal(result, undefined, "bounded await must resolve undefined on timeout");
    },
  );
  assert.equal(cleanupPromises.length, 1, "settleCleanup must register cleanup with waitUntil");
  assert.equal(cleanupFinished, false, "raw cleanup is still running after bounded await");
  let trackedSettled = false;
  void cleanupPromises[0].then(() => {
    trackedSettled = true;
  });
  await Promise.resolve();
  assert.equal(
    trackedSettled,
    false,
    "registered waitUntil promise must stay pending after response-path timeout",
  );
  resolveCleanup();
  await Promise.all(cleanupPromises);
  assert.equal(trackedSettled, true, "registered waitUntil promise settles with raw cleanup");
  assert.equal(cleanupFinished, true, "raw cleanup runs to completion in background");

  // 6. settleCleanup with a factory thunk detaches from an aborted ambient request.signal
  // while enforcing a bounded cleanup deadline in the ambient Supabase abort context.
  const detachedTasks: Promise<unknown>[] = [];
  const abortedRequest = new AbortController();
  abortedRequest.abort(new DOMException("client disconnected", "AbortError"));
  let observedSignal: AbortSignal | undefined;
  let observedTimeoutMs: number | undefined;
  await runWithWaitUntil(
    (p) => detachedTasks.push(p),
    () =>
      runWithRequestSignal(abortedRequest.signal, async () => {
        const result = await settleCleanup(
          async () => {
            const ctx = getSupabaseAbortContext();
            observedSignal = ctx?.signal;
            observedTimeoutMs = ctx?.timeoutMs;
            return "detached-ok";
          },
          50,
          120,
        );
        assert.equal(result, "detached-ok");
      }),
  );
  await Promise.all(detachedTasks);
  assert.ok(observedSignal instanceof AbortSignal, "detached cleanup scope must provide a deadline signal");
  assert.notEqual(observedSignal, abortedRequest.signal, "cleanup scope must ignore client request.signal");
  assert.equal(observedSignal?.aborted, false, "cleanup deadline signal must start un-aborted");
  assert.equal(observedTimeoutMs, 120, "cleanup scope must expose configured deadlineMs");
}

type ThreadState = {
  id: string;
  owner_id: string;
  title: string;
  pinned: number;
  head_id: string | null;
  updated_at: number;
  revision: number;
  active_run_id: string | null;
  thread_skill_ids: string;
};

type MessageState = {
  id: string;
  thread_id: string;
  parent_id: string | null;
  role: "user" | "assistant";
  created_at: number;
  text: string;
  status: string;
  citations: string | null;
  usage: string | null;
  quiz_eligible: number | null;
  payload: string;
};

type RunState = {
  id: string;
  thread_id: string;
  owner_id: string;
  assistant_id: string;
  status: string;
  updated_at: number;
};

type AdmissionRow = {
  call_id: string;
  scope_key: string;
  window_start: number;
  expires_at: number;
};

type ActiveRow = {
  call_id: string;
  scope_key: string;
  expires_at: number;
};

const fixtureApiKey = "fixture-litellm-key";
const modelAliases: Record<string, string> = {
  deepseek: "DeepSeek V4 Flash 1017",
  "qwen-flash": "Qwen3.8 Flash Next",
  minimax: "Minimax M3.1",
  glm: "GLM 5.3",
  "qwen-small": "Qwen3.8-27B (small)",
};
function capabilityFingerprint(parts: string[]) {
  return createHash("sha256")
    .update(JSON.stringify([fixtureApiKey, ...parts]))
    .digest("hex");
}

function createStudyStore() {
  const threads = new Map<string, ThreadState>();
  const messages = new Map<string, MessageState>();
  const runs = new Map<string, RunState>();
  let admissions: AdmissionRow[] = [];
  let active: ActiveRow[] = [];

  function ok(results: unknown[] = [], changes = 0) {
    return { results, meta: { changes }, success: true };
  }

  function execute(query: string, args: unknown[]) {
    const sql = query.replace(/\s+/g, " ").trim();

    if (sql.startsWith("SELECT key,fingerprint,payload FROM chat_capabilities WHERE key IN")) {
      return ok(
        args.flatMap((rawKey) => {
          const key = String(rawKey);
          if (key === "embeddings") return [];
          const alias = modelAliases[key];
          if (!alias) return [];
          return [
            {
              key,
              fingerprint: capabilityFingerprint([alias]),
              payload: JSON.stringify({
                efforts: ["off", "low", "high", "max"],
                media: [],
                usage: true,
              }),
            },
          ];
        }),
      );
    }

    if (sql.startsWith("SELECT payload FROM chat_capabilities")) {
      const key = String(args[0]);
      if (key === "embeddings") return ok([]);
      return ok([
        {
          payload: JSON.stringify({
            efforts: ["off", "low", "high", "max"],
            media: [],
            usage: true,
          }),
        },
      ]);
    }

    if (sql.startsWith("DELETE FROM finals_ai_admissions WHERE expires_at<=")) {
      const now = Number(args[0]);
      const before = admissions.length;
      admissions = admissions.filter((r) => r.expires_at > now);
      return ok([], before - admissions.length);
    }

    if (sql.startsWith("DELETE FROM finals_ai_active WHERE expires_at<=")) {
      const now = Number(args[0]);
      const before = active.length;
      active = active.filter((r) => r.expires_at > now);
      return ok([], before - active.length);
    }

    if (sql.startsWith("INSERT INTO finals_ai_admissions")) {
      const [callId, scopeKey, windowStart, expiresAt, , , now, limit] = args;
      const count = admissions.filter(
        (r) =>
          r.scope_key === String(scopeKey) &&
          r.window_start === Number(windowStart) &&
          r.expires_at > Number(now),
      ).length;
      if (count < Number(limit)) {
        admissions.push({
          call_id: String(callId),
          scope_key: String(scopeKey),
          window_start: Number(windowStart),
          expires_at: Number(expiresAt),
        });
        return ok([], 1);
      }
      return ok([], 0);
    }

    if (sql.startsWith("INSERT INTO finals_ai_active")) {
      const [callId, scopeKey, expiresAt, , now, limit] = args;
      const count = active.filter(
        (r) => r.scope_key === String(scopeKey) && r.expires_at > Number(now),
      ).length;
      if (count < Number(limit)) {
        active.push({
          call_id: String(callId),
          scope_key: String(scopeKey),
          expires_at: Number(expiresAt),
        });
        return ok([], 1);
      }
      return ok([], 0);
    }

    if (sql.startsWith("DELETE FROM finals_ai_admissions WHERE call_id=")) {
      const callId = String(args[0]);
      const before = admissions.length;
      admissions = admissions.filter((r) => r.call_id !== callId);
      return ok([], before - admissions.length);
    }

    if (sql.startsWith("DELETE FROM finals_ai_active WHERE call_id=")) {
      const callId = String(args[0]);
      const before = active.length;
      active = active.filter((r) => r.call_id !== callId);
      return ok([], before - active.length);
    }

    if (sql.startsWith("INSERT INTO chat_threads")) {
      const [id, ownerId, title, , updatedAt] = args;
      threads.set(String(id), {
        id: String(id),
        owner_id: String(ownerId),
        title: String(title),
        pinned: 0,
        head_id: null,
        updated_at: Number(updatedAt),
        revision: 0,
        active_run_id: null,
        thread_skill_ids: "[]",
      });
      return ok([], 1);
    }

    if (sql.startsWith("SELECT id,title,pinned,head_id AS")) {
      const [id, ownerId] = args;
      const t = threads.get(String(id));
      if (!t || t.owner_id !== String(ownerId)) return ok([]);
      return ok([
        {
          id: t.id,
          title: t.title,
          pinned: t.pinned,
          headId: t.head_id,
          updatedAt: t.updated_at,
          revision: t.revision,
          activeRunId: t.active_run_id,
          skillJson: t.thread_skill_ids,
        },
      ]);
    }

    if (sql.startsWith("UPDATE chat_threads SET title=")) {
      const [title, headId, activeRunId, updatedAt, settings, id, ownerId, revision] = args;
      const t = threads.get(String(id));
      if (
        !t ||
        t.owner_id !== String(ownerId) ||
        t.revision !== Number(revision) ||
        t.active_run_id !== null
      ) {
        return ok([], 0);
      }
      t.title = String(title);
      t.head_id = String(headId);
      t.active_run_id = String(activeRunId);
      t.updated_at = Number(updatedAt);
      t.revision += 1;
      t.thread_skill_ids = String(settings);
      return ok([], 1);
    }

    if (sql.startsWith("UPDATE chat_threads SET active_run_id=NULL WHERE id=")) {
      const [threadId, ownerId, runId] = args;
      const t = threads.get(String(threadId));
      if (t && t.owner_id === String(ownerId)) {
        if (!runId || t.active_run_id === String(runId)) {
          t.active_run_id = null;
          return ok([], 1);
        }
      }
      return ok([], 0);
    }

    if (sql.startsWith("INSERT INTO chat_messages") && sql.includes("'user'")) {
      const [id, threadId, parentId, createdAt, text, payload] = args;
      messages.set(String(id), {
        id: String(id),
        thread_id: String(threadId),
        parent_id: parentId ? String(parentId) : null,
        role: "user",
        created_at: Number(createdAt),
        text: String(text),
        status: "complete",
        citations: "[]",
        usage: null,
        quiz_eligible: 0,
        payload: String(payload),
      });
      return ok([], 1);
    }

    if (sql.startsWith("INSERT INTO chat_messages") && sql.includes("'assistant'")) {
      const [id, threadId, parentId, createdAt] = args;
      messages.set(String(id), {
        id: String(id),
        thread_id: String(threadId),
        parent_id: parentId ? String(parentId) : null,
        role: "assistant",
        created_at: Number(createdAt),
        text: "",
        status: "pending",
        citations: "[]",
        usage: null,
        quiz_eligible: 0,
        payload: "{}",
      });
      return ok([], 1);
    }

    if (sql.startsWith("SELECT id FROM chat_runs WHERE id=?")) {
      const run = runs.get(String(args[0]));
      return ok(run ? [{ id: run.id }] : []);
    }

    if (sql.startsWith("SELECT id FROM chat_messages WHERE thread_id=? AND role='user'")) {
      const threadId = String(args[0]);
      const user = [...messages.values()].find(
        (message) => message.thread_id === threadId && message.role === "user",
      );
      return ok(user ? [{ id: user.id }] : []);
    }

    if (sql.startsWith("INSERT INTO chat_runs")) {
      const [id, threadId, ownerId, assistantId, createdAt, updatedAt] = args;
      runs.set(String(id), {
        id: String(id),
        thread_id: String(threadId),
        owner_id: String(ownerId),
        assistant_id: String(assistantId),
        status: "running",
        updated_at: Number(updatedAt ?? createdAt),
      });
      return ok([], 1);
    }

    if (sql.startsWith("UPDATE chat_messages SET text=")) {
      const [text, , , status, citations, usage, quizEligible, assistantId, threadId, runId] = args;
      const run = runs.get(String(runId));
      const msg = messages.get(String(assistantId));
      if (!run || !msg || msg.thread_id !== String(threadId)) return ok([], 0);
      if (run.status !== "running" && run.status !== "cancelling") return ok([], 0);
      msg.text = String(text);
      msg.status = status === "complete" && run.status === "cancelling" ? "cancelled" : String(status);
      msg.citations = String(citations);
      msg.usage = usage ? String(usage) : null;
      msg.quiz_eligible = Number(quizEligible);
      if (sql.includes("RETURNING")) {
        return ok(
          [
            {
              id: msg.id,
              parentId: msg.parent_id,
              role: msg.role,
              text: msg.text,
              status: msg.status,
              citations: msg.citations,
              usage: msg.usage,
              quiz_eligible: msg.quiz_eligible,
              payload: msg.payload,
            },
          ],
          1,
        );
      }
      return ok([], 1);
    }

    if (sql.startsWith("UPDATE chat_runs SET status=CASE")) {
      const [status, , now, runId, ownerId, threadId] = args;
      const run = runs.get(String(runId));
      if (
        !run ||
        run.owner_id !== String(ownerId) ||
        run.thread_id !== String(threadId) ||
        (run.status !== "running" && run.status !== "cancelling")
      ) {
        return ok([], 0);
      }
      if (status !== "pending") {
        run.status = run.status === "cancelling" ? "cancelled" : String(status);
      }
      run.updated_at = Number(now);
      return ok(sql.includes("RETURNING") ? [{ status: run.status }] : [], 1);
    }

    if (sql.startsWith("SELECT m.id FROM chat_messages m JOIN chat_threads t")) {
      const [threadId, ownerId] = args;
      const t = threads.get(String(threadId));
      if (!t || t.owner_id !== String(ownerId) || !t.head_id) return ok([]);
      const msg = messages.get(t.head_id);
      if (!msg || msg.thread_id !== t.id) return ok([]);
      return ok([{ id: msg.id }]);
    }

    if (sql.startsWith("SELECT status FROM chat_runs")) {
      const [runId, threadId, ownerId] = args;
      const run = runs.get(String(runId));
      if (!run || run.thread_id !== String(threadId) || run.owner_id !== String(ownerId)) {
        return ok([]);
      }
      return ok([{ status: run.status }]);
    }

    if (sql.includes("FROM chat_messages WHERE thread_id=") && sql.includes("AND id=")) {
      const [threadId, id] = args;
      const msg = messages.get(String(id));
      if (!msg || msg.thread_id !== String(threadId)) return ok([]);
      return ok([
        {
          id: msg.id,
          parentId: msg.parent_id,
          role: msg.role,
          text: msg.text,
          status: msg.status,
          citations: msg.citations,
          usage: msg.usage,
          quiz_eligible: msg.quiz_eligible,
          payload: msg.payload,
        },
      ]);
    }

    if (sql.includes("FROM chat_messages") && sql.includes("thread_id=")) {
      const threadId = String(args[0]);
      const rows = [...messages.values()]
        .filter((m) => m.thread_id === threadId)
        .sort((a, b) => a.created_at - b.created_at)
        .map((m) => ({
          id: m.id,
          parentId: m.parent_id,
          role: m.role,
          text: m.text,
          status: m.status,
          citations: m.citations,
          usage: m.usage,
          quiz_eligible: m.quiz_eligible,
          payload: m.payload,
        }));
      return ok(rows);
    }

    // Reconcile, skills, attachments, checkpoints, reasoning, run_skills, etc.
    return ok([], 0);
  }

  function admitAiCall(params: Record<string, unknown>) {
    const now = Number(params.p_now);
    const windowStart = Number(params.p_window_start);
    const callId = String(params.p_call_id);
    const admissionExpires = Number(params.p_admission_expires_at);
    const activeExpires = Number(params.p_active_expires_at);
    let hash = 0;
    for (const ch of callId) {
      hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
    }
    const stripe = hash & 15;
    const globalScope = `global:${stripe}`;
    const anonGlobalScope =
      params.p_anon_global_per_minute == null
        ? null
        : `anon-global:${stripe}`;
    admissions = admissions.filter((row) => row.expires_at > now);
    active = active.filter((row) => row.expires_at > now);

    type ScopeCheck = {
      scopeKey: string;
      match: (key: string) => boolean;
      perMinute: number;
      concurrent: number;
      deniedScope: string;
    };
    const checks: ScopeCheck[] = [];
    const addExact = (
      scopeKey: unknown,
      perMinute: unknown,
      concurrent: unknown,
      deniedScope: string,
    ) => {
      if (scopeKey == null) return;
      const key = String(scopeKey);
      checks.push({
        scopeKey: key,
        match: (candidate) => candidate === key,
        perMinute: Number(perMinute),
        concurrent: Number(concurrent),
        deniedScope,
      });
    };
    addExact(
      params.p_user_scope,
      params.p_user_per_minute,
      params.p_user_concurrent,
      "user",
    );
    addExact(
      params.p_anon_ip_scope,
      params.p_anon_ip_per_minute,
      params.p_anon_ip_concurrent,
      "anon-ip",
    );
    addExact(
      params.p_ip_scope,
      params.p_ip_per_minute,
      params.p_ip_concurrent,
      "ip",
    );
    if (anonGlobalScope) {
      checks.push({
        scopeKey: anonGlobalScope,
        match: (key) => key === "anon-global" || key.startsWith("anon-global:"),
        perMinute: Number(params.p_anon_global_per_minute),
        concurrent: Number(params.p_anon_global_concurrent),
        deniedScope: "anon-global",
      });
    }
    checks.push({
      scopeKey: globalScope,
      match: (key) => key === "global" || key.startsWith("global:"),
      perMinute: Number(params.p_global_per_minute),
      concurrent: Number(params.p_global_concurrent),
      deniedScope: "global",
    });

    for (const check of checks) {
      const rateCount = admissions.filter(
        (row) =>
          check.match(row.scope_key) &&
          row.window_start === windowStart &&
          row.expires_at > now,
      ).length;
      if (rateCount >= check.perMinute) {
        return { admitted: false, scope: check.deniedScope, kind: "rate" };
      }
      const concurrentCount = active.filter(
        (row) => check.match(row.scope_key) && row.expires_at > now,
      ).length;
      if (concurrentCount >= check.concurrent) {
        return {
          admitted: false,
          scope: check.deniedScope,
          kind: "concurrency",
        };
      }
    }
    for (const check of checks) {
      admissions.push({
        call_id: callId,
        scope_key: check.scopeKey,
        window_start: windowStart,
        expires_at: admissionExpires,
      });
      active.push({
        call_id: callId,
        scope_key: check.scopeKey,
        expires_at: activeExpires,
      });
    }
    return { admitted: true };
  }

  function releaseAiCall(callId: string) {
    active = active.filter((r) => r.call_id !== callId);
  }

  return {
    threads,
    runs,
    messages,
    getActiveCount: () => active.length,
    admitAiCall,
    releaseAiCall,
    batch(statements: { query: string; args: unknown[] }[]) {
      return statements.map(({ query, args }) => execute(query, args));
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function verifyWorkerEndToEnd() {
  const server = new URL("../dist/server/", import.meta.url);
  const chunks = (await readdir(server, { recursive: true })).filter(
    (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
  );

  const store = createStudyStore();
  let providerMode: "slow" | "fast" | "error" = "slow";
  let providerCallCount = 0;

  const wrapperCode = `
import appWorker from "./index.js";
export default {
  async fetch(request, env, ctx) {
    let waitUntilCalls = 0;
    const wrappedCtx = {
      waitUntil(promise) {
        waitUntilCalls++;
        ctx.waitUntil(promise);
      },
      passThroughOnException() {
        ctx.passThroughOnException();
      },
    };
    const response = await appWorker.fetch(request, env, wrappedCtx);
    const out = new Response(response.body, response);
    out.headers.set("x-test-waituntil-calls", String(waitUntilCalls));
    return out;
  },
};
`;

  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: [
      {
        type: "ESModule",
        path: fileURLToPath(new URL("__waituntil_wrapper.js", server)),
        contents: wrapperCode,
      },
      ...["index.js", ...chunks].map((file) => ({
        type: "ESModule" as const,
        path: fileURLToPath(new URL(file, server)),
      })),
    ],
    modulesRoot: fileURLToPath(server),
    compatibilityDate: "2026-05-15",
    compatibilityFlags: ["nodejs_compat"],
    r2Buckets: ["COURSE_PDFS"],
    bindings: {
      SUPABASE_URL: "https://supabase.test",
      SUPABASE_PUBLISHABLE_KEY: "pub-key",
      SUPABASE_SECRET_KEY: "secret-key",
      OU_LITELLM_BASE_URL: "https://provider.test/v1",
      OU_LITELLM_API_KEY: fixtureApiKey,
      FINALS_GUEST_SIGNING_KEY: "fixture-guest-signing-key",
      FINALS_RATE_LIMIT_KEY: "fixture-rate-limit-key",
      FINALS_LIVE_AI: "true",
      FINALS_PRIVATE_CHAT: "true",
    },
    async outboundService(request) {
      const url = new URL(request.url);

      if (url.hostname === "supabase.test") {
        if (url.pathname === "/auth/v1/user") {
          return Response.json({
            id: "signed-in-student-1",
            email: "student@ou.edu",
            email_confirmed_at: "2026-01-01T00:00:00Z",
            app_metadata: { oucop_admin: true },
          });
        }
        if (url.pathname === "/rest/v1/rpc/study_batch") {
          const body = (await request.json()) as {
            statements: { query: string; args: unknown[] }[];
          };
          return Response.json(store.batch(body.statements));
        }
        if (url.pathname === "/rest/v1/rpc/admit_ai_call") {
          const body = (await request.json()) as Record<string, unknown>;
          return Response.json(store.admitAiCall(body));
        }
        if (url.pathname === "/rest/v1/rpc/release_ai_call") {
          const body = (await request.json()) as { p_call_id?: string };
          if (body.p_call_id) store.releaseAiCall(String(body.p_call_id));
          return Response.json(null);
        }
        if (url.pathname === "/rest/v1/rpc/admit_rate_scopes") {
          return Response.json({ admitted: true });
        }
        if (url.pathname === "/rest/v1/rpc/refund_rate_scopes") {
          return Response.json(null);
        }
        if (url.pathname === "/rest/v1/rpc/course_question_bank") {
          const body = (await request.json()) as { course_id?: string; exam_version?: string | null };
          let data: { exams?: Record<string, unknown>; drills?: unknown[] } = {};
          try {
            data = JSON.parse(await readFile(new URL(`../data/${body.course_id ?? ""}.json`, import.meta.url), "utf8"));
          } catch {
            /* unknown fixture course returns empty catalog */
          }
          const version = body.exam_version ?? null;
          return Response.json(version
            ? { exams: data.exams?.[version] ? { [version]: data.exams[version] } : {}, drills: [] }
            : { exams: data.exams ?? {}, drills: data.drills ?? [] });
        }
        return Response.json([]);
      }

      if (url.hostname === "provider.test") {
        providerCallCount++;
        const mode = providerMode;
        const encoder = new TextEncoder();

        if (mode === "error") {
          return new Response(
            JSON.stringify({ error: { message: "upstream failure" } }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          );
        }

        if (mode === "fast") {
          const payload =
            `data: ${JSON.stringify({ choices: [{ delta: { content: "Short verified answer." }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n";
          return new Response(payload, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }

        // Slow stream that emits periodic tokens after client disconnect to verify
        // background completion and lock cleanup under ctx.waitUntil.
        let interval: ReturnType<typeof setInterval> | undefined;
        let ticks = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (chunk: string) => {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`,
                ),
              );
            };
            send("Partial chunk...");
            interval = setInterval(() => {
              ticks++;
              try {
                if (ticks >= 6) {
                  clearInterval(interval);
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
                        "data: [DONE]\n\n",
                    ),
                  );
                  controller.close();
                } else {
                  send(` token-${ticks}`);
                }
              } catch {
                if (interval !== undefined) clearInterval(interval);
              }
            }, 50);
          },
          cancel() {
            if (interval !== undefined) clearInterval(interval);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      return new Response("Not found", { status: 404 });
    },
  }));

  const baseUrl = await worker.ready;

  async function startAndDisconnectStream(
    path: string,
    headers: Record<string, string>,
    body: unknown,
  ) {
    const url = new URL(path, baseUrl);
    const payload = JSON.stringify(body);
    return new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      abortStart: number;
    }>((resolve, reject) => {
      const req = http.request(
        url,
        {
          method: "POST",
          headers: {
            ...headers,
            Origin: url.origin,
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(payload)),
          },
        },
        (res) => {
          let received = "";
          res.on("data", (chunk: Buffer) => {
            received += chunk.toString("utf8");
            if (received.includes("Partial chunk...")) {
              const abortStart = Date.now();
              res.destroy();
              req.destroy();
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                abortStart,
              });
            }
          });
          res.on("end", () => {
            if (!received.includes("Partial chunk...")) {
              reject(new Error(`Stream ended before delta: ${received}`));
            }
          });
          res.on("error", () => {});
        },
      );
      req.on("error", () => {});
      req.write(payload);
      req.end();
    });
  }

  try {
    // ------------------------------------------------------------------
    // Scenario 1: Anonymous guest aborts mid-stream -> immediate retry gets 200 (not 429)
    // ------------------------------------------------------------------
    const tutorPath =
      "/api/finals/pharmaceutical-care-i-health-module/tutor-chat";
    const tutorBase = new URL(tutorPath, baseUrl).toString();
    const guestCreate = await worker.dispatchFetch(`${tutorBase}/threads`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl.origin,
      },
      body: JSON.stringify({ title: "Guest tutor session" }),
    });
    assert.equal(guestCreate.status, 201, "guest thread creation must succeed");
    const guestCookie = guestCreate.headers.get("set-cookie")?.split(";")[0];
    assert.ok(guestCookie, "guest thread creation must issue guest session cookie");
    const guestThread = ((await guestCreate.json()) as { thread: { id: string } }).thread;

    providerMode = "slow";
    const guestRunId1 = crypto.randomUUID();
    const guestAborted = await startAndDisconnectStream(
      `${tutorPath}/threads/${guestThread.id}/runs`,
      { Cookie: guestCookie },
      {
        id: guestRunId1,
        text: "Explain beta-blocker pharmacology",
        model: "deepseek",
        effort: "low",
      },
    );
    assert.equal(guestAborted.status, 200);
    assert.ok(
      Number(guestAborted.headers["x-test-waituntil-calls"]) >= 1,
      "startRun must register streaming lifecycle promise with ctx.waitUntil",
    );
    assert.equal(
      guestAborted.headers["content-type"],
      "text/event-stream; charset=utf-8",
      "SSE content-type header must remain unchanged",
    );

    const abortStart = guestAborted.abortStart;

    await waitFor(
      () =>
        store.threads.get(guestThread.id)?.active_run_id === null &&
        store.getActiveCount() === 0,
      2000,
      `guest post-abort lock cleanup (active_run_id=${store.threads.get(guestThread.id)?.active_run_id}, run=${store.runs.get(guestRunId1)?.status}, activeLeases=${store.getActiveCount()})`,
    );
    const guestCleanupMs = Date.now() - abortStart;
    assert.equal(
      store.runs.get(guestRunId1)?.status,
      "complete",
      "disconnected guest run must finish in background and be saved as complete",
    );
    const guestAssistant = [...store.messages.values()].find(
      (message) => message.thread_id === guestThread.id && message.role === "assistant",
    );
    assert.equal(guestAssistant?.status, "complete");
    assert.ok(
      guestAssistant?.text.includes("token-5"),
      "disconnected guest run must persist tokens generated after disconnect",
    );

    // Immediate next anonymous guest request must succeed with HTTP 200 (not 429 or 409).
    providerMode = "fast";
    const guestRunId2 = crypto.randomUUID();
    const guestRetryRes = await worker.dispatchFetch(
      `${tutorBase}/threads/${guestThread.id}/runs`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: baseUrl.origin,
          Cookie: guestCookie,
        },
        body: JSON.stringify({
          id: guestRunId2,
          text: "Give a concise summary",
          model: "deepseek",
          effort: "low",
        }),
      },
    );
    assert.equal(guestRetryRes.status, 200, "immediate guest retry must return 200, not 429");
    const guestRetryBody = await guestRetryRes.text();
    assert.ok(guestRetryBody.includes("event: done"), "guest retry must complete cleanly");
    await waitFor(
      () =>
        store.threads.get(guestThread.id)?.active_run_id === null &&
        store.getActiveCount() === 0,
      2000,
      "guest retry completion cleanup",
    );

    // ------------------------------------------------------------------
    // Scenario 2: Signed-in student aborts mid-stream -> immediate follow-up gets 200 (not 409)
    // ------------------------------------------------------------------
    const signedHeaders = {
      "Content-Type": "application/json",
      Origin: baseUrl.origin,
      Cookie: "oucop_access=valid-token",
    };
    const privateCreate = await worker.dispatchFetch(new URL("/api/chat/threads", baseUrl).toString(), {
      method: "POST",
      headers: signedHeaders,
      body: JSON.stringify({ title: "Signed-in study thread" }),
    });
    assert.equal(privateCreate.status, 201);
    const privateThread = ((await privateCreate.json()) as { thread: { id: string } }).thread;

    providerMode = "slow";
    const signedRunId1 = crypto.randomUUID();
    const signedAborted = await startAndDisconnectStream(
      `/api/chat/threads/${privateThread.id}/runs`,
      { Cookie: "oucop_access=valid-token" },
      {
        id: signedRunId1,
        text: "Walk through renal clearance",
        model: "deepseek",
        effort: "low",
      },
    );
    assert.equal(signedAborted.status, 200);
    assert.ok(Number(signedAborted.headers["x-test-waituntil-calls"]) >= 1);
    const signedAbortStart = signedAborted.abortStart;

    await waitFor(
      () =>
        store.threads.get(privateThread.id)?.active_run_id === null &&
        store.getActiveCount() === 0,
      2000,
      "signed-in post-abort lock cleanup",
    );
    const signedCleanupMs = Date.now() - signedAbortStart;
    assert.equal(
      store.runs.get(signedRunId1)?.status,
      "complete",
      "disconnected signed-in run must finish in background and be saved as complete",
    );
    const signedAssistant = [...store.messages.values()].find(
      (message) => message.thread_id === privateThread.id && message.role === "assistant",
    );
    assert.equal(signedAssistant?.status, "complete");
    assert.ok(
      signedAssistant?.text.includes("token-5"),
      "disconnected signed-in run must persist tokens generated after disconnect",
    );

    // Immediate follow-up in the same thread must succeed with HTTP 200 (not 409).
    providerMode = "fast";
    const signedRunId2 = crypto.randomUUID();
    const signedFollowUp = await worker.dispatchFetch(
      new URL(`/api/chat/threads/${privateThread.id}/runs`, baseUrl).toString(),
      {
        method: "POST",
        headers: signedHeaders,
        body: JSON.stringify({
          id: signedRunId2,
          text: "Continue with glomerular filtration",
          model: "deepseek",
          effort: "low",
        }),
      },
    );
    assert.equal(signedFollowUp.status, 200, "immediate signed-in follow-up must return 200, not 409");
    const signedFollowUpBody = await signedFollowUp.text();
    assert.ok(signedFollowUpBody.includes("event: done"));
    await waitFor(
      () =>
        store.threads.get(privateThread.id)?.active_run_id === null &&
        store.getActiveCount() === 0,
      2000,
      "signed-in follow-up cleanup",
    );

    // ------------------------------------------------------------------
    // Scenario 3: Upstream provider error after SSE headers flush -> locks released, retry succeeds
    // ------------------------------------------------------------------
    providerMode = "error";
    const errorRunId = crypto.randomUUID();
    const errorRes = await worker.dispatchFetch(
      new URL(`/api/chat/threads/${privateThread.id}/runs`, baseUrl).toString(),
      {
        method: "POST",
        headers: signedHeaders,
        body: JSON.stringify({
          id: errorRunId,
          text: "Trigger provider error",
          model: "deepseek",
          effort: "low",
        }),
      },
    );
    assert.equal(errorRes.status, 200);
    const errorBody = await errorRes.text();
    assert.ok(errorBody.includes("event: error"), "provider error must emit SSE error event");
    await waitFor(
      () =>
        store.threads.get(privateThread.id)?.active_run_id === null &&
        store.getActiveCount() === 0,
      2000,
      "provider error cleanup",
    );
    assert.equal(store.runs.get(errorRunId)?.status, "interrupted");

    providerMode = "fast";
    const postErrorRetry = await worker.dispatchFetch(
      new URL(`/api/chat/threads/${privateThread.id}/runs`, baseUrl).toString(),
      {
        method: "POST",
        headers: signedHeaders,
        body: JSON.stringify({
          id: crypto.randomUUID(),
          text: "Retry after error",
          model: "deepseek",
          effort: "low",
        }),
      },
    );
    assert.equal(postErrorRetry.status, 200);
    assert.ok((await postErrorRetry.text()).includes("event: done"));

    console.log(
      `Verified ctx.waitUntil streaming lifecycle & lock cleanup: guest abort cleanup=${guestCleanupMs}ms, signed-in abort cleanup=${signedCleanupMs}ms, providerCalls=${providerCallCount}.`,
    );
  } finally {
    await worker.dispose();
  }
}

await verifyWorkerContextUnit();
await verifyWorkerEndToEnd();
