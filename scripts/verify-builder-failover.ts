import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export const env = {
              SUPABASE_URL: "https://supabase.test",
              SUPABASE_PUBLISHABLE_KEY: "pub-key",
              SUPABASE_SECRET_KEY: "secret-key",
              OU_LITELLM_BASE_URL: "https://litellm.test/v1",
              OU_LITELLM_API_KEY: "fixture-api-key",
              FINALS_LIVE_AI: "true",
              FINALS_AI_ALTERNATE_ENABLED: "true",
              GUIDED_LEARNING_TEXT_MODEL: "Primary Model",
              GUIDED_LEARNING_TEXT_PROFILE: "study-json",
              GUIDED_LEARNING_TEXT_ALTERNATE: "Alternate Model",
              GUIDED_LEARNING_TEXT_ALTERNATE_PROFILE: "json",
            };`,
          ),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith("/lib/finals/ai-admission.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: "export async function admitProviderCall() { return { leaseId: 'fixture-lease' }; } export async function releaseProviderCall() {}",
      };
    }
    return nextLoad(url, context);
  },
});

const {
  ask,
  builderBudget,
  generationPlan,
  repairPlanFor,
} = await import("../lib/finals/custom-generator");
const { OuError } = await import("../lib/finals/ou-provider");
const { BuilderOutputError } = await import("../lib/finals/builder-schemas");
const { findCourse } = await import("../lib/finals/catalog");

const primaryProfile = { model: "Primary Model", reasoningOptions: true, jsonOnly: true };
const alternateProfile = { model: "Alternate Model", reasoningOptions: false, jsonOnly: true };
const bothProfiles = [primaryProfile, alternateProfile];

const course = findCourse("pharmacokinetics");
assert.ok(course, "pharmacokinetics course must exist");

const testScope = {
  user: "test-user",
  course: course.id,
  courseTitle: course.title,
  data: course.data,
  customOnly: course.customOnly,
};

const testSchema = {
  name: "test_schema",
  definition: {
    type: "object",
    additionalProperties: false,
    required: ["ok"],
    properties: { ok: { type: "boolean" } },
  },
};

type LogEntry = { level: "info" | "warn"; payload: Record<string, unknown> };

function captureBuilderAttemptLogs() {
  const logs: LogEntry[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const push = (fallbackLevel: "info" | "warn", args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]) as Record<string, unknown>;
        if (parsed.event === "finals_builder_model_attempt") {
          const level = parsed.level === "warn" ? "warn" : "info";
          logs.push({ level, payload: parsed });
          return;
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }
    if (args[0] === "finals_builder_model_attempt" && args[1] && typeof args[1] === "object") {
      logs.push({ level: fallbackLevel, payload: args[1] as Record<string, unknown> });
    }
  };
  console.log = (...args: unknown[]) => push("info", args);
  console.info = (...args: unknown[]) => push("info", args);
  console.warn = (...args: unknown[]) => push("warn", args);
  return {
    logs,
    restore() {
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
    },
  };
}

function jsonCompletion(content: string) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_fixture",
      choices: [{ message: { content }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

// 1. builder-fallback-ordering: monotonic alternate selection across attempts 2..5
function testGenerationPlanOrdering() {
  const plans = [0, 1, 2, 3, 4, 5].map((attempt) => generationPlan(attempt, bothProfiles));
  assert.equal(plans[0].label, "primary");
  assert.equal(plans[0].model, primaryProfile.model);
  assert.equal(plans[0].strategy, "json-schema");
  assert.equal(plans[0].itemLimit, undefined);

  assert.equal(plans[1].label, "primary");
  assert.equal(plans[1].model, primaryProfile.model);
  assert.equal(plans[1].strategy, "json-object");
  assert.equal(plans[1].itemLimit, undefined);

  for (const attempt of [2, 3, 4, 5]) {
    assert.equal(plans[attempt].label, "alternate", `attempt ${attempt} must select alternate`);
    assert.equal(plans[attempt].model, alternateProfile.model, `attempt ${attempt} must use alternate model`);
  }
  assert.equal(plans[2].strategy, "json-schema");
  assert.equal(plans[3].strategy, "json-object");
  assert.equal(plans[4].strategy, "json-object-single");
  assert.equal(plans[4].itemLimit, 1);
  assert.equal(plans[4].reasoningOptions, false);
  assert.equal(plans[5].strategy, "json-object-single");
  assert.equal(plans[5].itemLimit, 1);

  const revertsToPrimaryOnAttempt4 = plans[4].label === "primary";
  assert.equal(revertsToPrimaryOnAttempt4, false, "builder-fallback-ordering: revertsToPrimaryOnAttempt4 must be false");

  // Single-profile behavior stays on primary across all attempts.
  for (const attempt of [0, 1, 2, 3, 4, 5]) {
    const single = generationPlan(attempt, [primaryProfile]);
    assert.equal(single.label, "primary");
    assert.equal(single.model, primaryProfile.model);
  }
}

// 2. Same-request failover on unavailable, connection, model_access, rate_limit, and timeout
async function testSameRequestFailoverForEligibleErrors() {
  const scenarios: Array<{
    name: string;
    expectedKind: string;
    failPrimary: (init?: RequestInit) => Promise<Response>;
  }> = [
    {
      name: "unavailable (503)",
      expectedKind: "unavailable",
      failPrimary: async () => new Response(JSON.stringify({ error: { message: "upstream unavailable" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }),
    },
    {
      name: "connection (ECONNRESET)",
      expectedKind: "connection",
      failPrimary: async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      },
    },
    {
      name: "model_access (404 model_not_found)",
      expectedKind: "model_access",
      failPrimary: async () => new Response(JSON.stringify({ error: { code: "model_not_found", message: "model_not_found" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }),
    },
    {
      name: "rate_limit (429)",
      expectedKind: "rate_limit",
      failPrimary: async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "0" },
      }),
    },
  ];

  const origFetch = globalThis.fetch;
  try {
    for (const scenario of scenarios) {
      const seenModels: string[] = [];
      const seenBodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenModels.push(String(parsed.model));
        seenBodies.push(parsed);
        if (parsed.model === primaryProfile.model) {
          return scenario.failPrimary(init);
        }
        return jsonCompletion('{"ok":true}');
      }) as typeof fetch;

      const capture = captureBuilderAttemptLogs();
      try {
        const budget = builderBudget(85_000, 2, 75_000, bothProfiles);
        const result = await ask(
          testScope,
          { task: "test" },
          0,
          256,
          new AbortController().signal,
          "course-proposal",
          budget,
          testSchema,
          (value) => {
            if (!value || typeof value !== "object" || (value as { ok?: unknown }).ok !== true) {
              throw new BuilderOutputError("proposal_shape");
            }
            return value as { ok: true };
          },
        );
        assert.deepEqual(result.data, { ok: true }, `${scenario.name}: should succeed via alternate`);
        assert.equal(result.meta.profile, "alternate", `${scenario.name}: final meta profile must be alternate`);
        assert.equal(result.meta.model, alternateProfile.model, `${scenario.name}: final meta model must be alternate`);
        assert.equal(result.meta.strategy, "json-schema-failover", `${scenario.name}: strategy should record failover`);
        assert.equal(budget.calls, 2, `${scenario.name}: must stay within maxProviderCallsPerStep=2`);
        assert.equal(seenModels[0], primaryProfile.model, `${scenario.name}: first call must target primary`);
        assert.equal(seenModels.at(-1), alternateProfile.model, `${scenario.name}: failover call must target alternate`);
        assert.ok(seenBodies.at(-1)?.response_format, `${scenario.name}: schema response_format preserved on failover`);

        const failureLog = capture.logs.find((l) => l.payload.result === "failure");
        const successLog = capture.logs.find((l) => l.payload.result === "success");
        assert.ok(failureLog, `${scenario.name}: primary failure must be logged`);
        assert.equal(failureLog.payload.profile, "primary");
        assert.equal(failureLog.payload.model, primaryProfile.model);
        assert.equal(failureLog.payload.strategy, "json-schema");
        assert.equal(failureLog.payload.kind, scenario.expectedKind);

        assert.ok(successLog, `${scenario.name}: alternate failover success must be logged`);
        assert.equal(successLog.payload.profile, "alternate");
        assert.equal(successLog.payload.model, alternateProfile.model);
        assert.equal(successLog.payload.strategy, "json-schema-failover");
      } finally {
        capture.restore();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 3. Timeout reservation in runBuilderCall leaves >= minRetryBudgetMs for alternate failover
async function testTimeoutReservationAndFailover() {
  const origFetch = globalThis.fetch;
  const seenModels: string[] = [];
  let primaryDurationMs = 0;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenModels.push(String(parsed.model));
    if (parsed.model === primaryProfile.model) {
      const started = Date.now();
      return await new Promise<Response>((_resolve, reject) => {
        const keepAlive = setTimeout(() => {
          reject(new Error("safety timeout exceeded"));
        }, 10_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          primaryDurationMs = Date.now() - started;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        }, { once: true });
      });
    }
    return jsonCompletion('{"ok":true}');
  }) as typeof fetch;

  const capture = captureBuilderAttemptLogs();
  try {
    // persistenceReserveMs = 7000, minRetryBudgetMs = 12000, failoverJitterMs = 500
    // workMs = 20_800 => remainingMs = 13_800 => failoverCapMs = 1_300ms for primary, leaving >= 12_000ms for alternate.
    const budget = builderBudget(20_800, 2, 15_000, bothProfiles);
    const result = await ask(
      testScope,
      { task: "timeout-failover" },
      0,
      256,
      new AbortController().signal,
      "course-proposal",
      budget,
      testSchema,
      (value) => value as { ok: true },
    );
    assert.deepEqual(result.data, { ok: true });
    assert.equal(result.meta.profile, "alternate");
    assert.equal(result.meta.model, alternateProfile.model);
    assert.deepEqual(seenModels, [primaryProfile.model, alternateProfile.model]);
    assert.ok(primaryDurationMs >= 1_100 && primaryDurationMs < 2_500, `primary should time out at capped budget, got ${primaryDurationMs}ms`);
    const remainingBeforePersistence = budget.deadline - Date.now() - 7_000;
    assert.ok(remainingBeforePersistence >= 11_500, `expected >= ~12s remaining after capped primary timeout, got ${remainingBeforePersistence}ms`);

    const failureLog = capture.logs.find((l) => l.payload.result === "failure");
    const successLog = capture.logs.find((l) => l.payload.result === "success");
    assert.equal(failureLog?.payload.profile, "primary");
    assert.equal(failureLog?.payload.kind, "timeout");
    assert.equal(successLog?.payload.profile, "alternate");
    assert.equal(successLog?.payload.strategy, "json-schema-failover");
  } finally {
    capture.restore();
    globalThis.fetch = origFetch;
  }
}

// 4. Non-failover errors (credentials, budget, policy, cancelled) must never fail over
async function testNonFailoverErrorsNeverFailOver() {
  const cases: Array<{
    name: string;
    expectedKind: string;
    respond: () => Response;
  }> = [
    {
      name: "credentials (401)",
      expectedKind: "credentials",
      respond: () => new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    },
    {
      name: "budget (402)",
      expectedKind: "budget",
      respond: () => new Response(JSON.stringify({ error: { message: "out of credits" } }), {
        status: 402,
        headers: { "Content-Type": "application/json" },
      }),
    },
    {
      name: "policy (400 content_filter)",
      expectedKind: "policy",
      respond: () => new Response(JSON.stringify({ error: { code: "content_filter", message: "prompt blocked by content_policy" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    },
  ];

  const origFetch = globalThis.fetch;
  try {
    for (const c of cases) {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return c.respond();
      }) as typeof fetch;
      const budget = builderBudget(85_000, 2, 75_000, bothProfiles);
      await assert.rejects(
        () => ask(testScope, { task: c.name }, 0, 256, new AbortController().signal, "course-proposal", budget, testSchema, (v) => v),
        (error: unknown) => {
          assert.ok(error instanceof OuError);
          assert.equal(error.kind, c.expectedKind);
          return true;
        },
      );
      assert.equal(calls, 1, `${c.name}: must not fail over to alternate`);
      assert.equal(budget.calls, 1, `${c.name}: budget.calls must remain 1`);
    }

    // Cancelled via AbortSignal must not fail over.
    const controller = new AbortController();
    let cancelCalls = 0;
    globalThis.fetch = (async () => {
      cancelCalls++;
      controller.abort();
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }) as typeof fetch;
    const cancelBudget = builderBudget(85_000, 2, 75_000, bothProfiles);
    await assert.rejects(
      () => ask(testScope, { task: "cancel" }, 0, 256, controller.signal, "course-proposal", cancelBudget, testSchema, (v) => v),
      (error: unknown) => {
        assert.ok(error instanceof OuError);
        assert.equal(error.kind, "cancelled");
        return true;
      },
    );
    assert.equal(cancelCalls, 1, "cancelled request must not fail over to alternate");
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 5. same-request-repair routes primary attempt >= 1 to alternate and preserves itemLimit
async function testSameRequestRepairRoutingAndItemLimit() {
  // Direct repairPlanFor assertions for itemLimit preservation and routing.
  const repairAttempt0 = repairPlanFor(generationPlan(0, bothProfiles), bothProfiles);
  assert.equal(repairAttempt0.label, "primary");
  assert.equal(repairAttempt0.itemLimit, undefined);
  assert.equal(repairAttempt0.strategy, "same-request-repair");

  const repairAttempt1 = repairPlanFor(generationPlan(1, bothProfiles), bothProfiles);
  assert.equal(repairAttempt1.label, "alternate");
  assert.equal(repairAttempt1.model, alternateProfile.model);
  assert.equal(repairAttempt1.itemLimit, undefined);
  assert.equal(repairAttempt1.strategy, "same-request-repair");

  const repairAttempt4 = repairPlanFor(generationPlan(4, bothProfiles), bothProfiles);
  assert.equal(repairAttempt4.label, "alternate");
  assert.equal(repairAttempt4.model, alternateProfile.model);
  assert.equal(repairAttempt4.itemLimit, 1, "same-request-repair must preserve itemLimit=1 on attempt 4");
  assert.equal(repairAttempt4.strategy, "same-request-repair");

  const repairAttempt4Single = repairPlanFor(generationPlan(4, [primaryProfile]), [primaryProfile]);
  assert.equal(repairAttempt4Single.label, "primary");
  assert.equal(repairAttempt4Single.itemLimit, 1, "same-request-repair must preserve itemLimit=1 in single-profile mode");

  const origFetch = globalThis.fetch;
  try {
    // Attempt 1 (primary) -> invalid_output -> repair routes to alternate.
    {
      const seenModels: string[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenModels.push(String(parsed.model));
        if (seenModels.length === 1) return jsonCompletion('{"bad":true}');
        return jsonCompletion('{"ok":true}');
      }) as typeof fetch;

      const capture = captureBuilderAttemptLogs();
      try {
        const budget = builderBudget(85_000, 2, 75_000, bothProfiles);
        const result = await ask(
          testScope,
          { task: "repair-attempt-1" },
          1,
          256,
          new AbortController().signal,
          "course-proposal",
          budget,
          testSchema,
          (value) => {
            if (!value || typeof value !== "object" || (value as { ok?: unknown }).ok !== true) {
              throw new BuilderOutputError("proposal_shape");
            }
            return value as { ok: true };
          },
        );
        assert.deepEqual(result.data, { ok: true });
        assert.equal(result.meta.profile, "alternate");
        assert.equal(result.meta.model, alternateProfile.model);
        assert.equal(result.meta.strategy, "same-request-repair");
        assert.deepEqual(seenModels, [primaryProfile.model, alternateProfile.model]);
        assert.equal(capture.logs[0]?.payload.profile, "primary");
        assert.equal(capture.logs[1]?.payload.profile, "alternate");
        assert.equal(capture.logs[1]?.payload.strategy, "same-request-repair");
      } finally {
        capture.restore();
      }
    }

    // Attempt 0 (primary) -> invalid_output -> repair stays on primary.
    {
      const seenModels: string[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenModels.push(String(parsed.model));
        if (seenModels.length === 1) return jsonCompletion("not-json");
        return jsonCompletion('{"ok":true}');
      }) as typeof fetch;

      const budget = builderBudget(85_000, 2, 75_000, bothProfiles);
      const result = await ask(
        testScope,
        { task: "repair-attempt-0" },
        0,
        256,
        new AbortController().signal,
        "course-proposal",
        budget,
        testSchema,
        (value) => value as { ok: true },
      );
      assert.deepEqual(result.data, { ok: true });
      assert.equal(result.meta.profile, "primary");
      assert.equal(result.meta.strategy, "same-request-repair");
      assert.deepEqual(seenModels, [primaryProfile.model, primaryProfile.model]);
    }

    // Attempt 4 (alternate, itemLimit=1) -> response_format error -> repair stays on alternate.
    {
      const seenModels: string[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenModels.push(String(parsed.model));
        if (seenModels.length === 1) {
          return new Response(JSON.stringify({ error: { param: "response_format", message: "response_format unsupported" } }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return jsonCompletion('{"ok":true}');
      }) as typeof fetch;

      const budget = builderBudget(85_000, 2, 75_000, bothProfiles);
      const result = await ask(
        testScope,
        { task: "repair-attempt-4" },
        4,
        256,
        new AbortController().signal,
        "course-proposal",
        budget,
        testSchema,
        (value) => value as { ok: true },
      );
      assert.deepEqual(result.data, { ok: true });
      assert.equal(result.meta.profile, "alternate");
      assert.equal(result.meta.strategy, "same-request-repair");
      assert.deepEqual(seenModels, [alternateProfile.model, alternateProfile.model]);
    }

    // Single-profile mode: unavailable rethrows cleanly without unhandled errors; repair stays on primary.
    {
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        return new Response(JSON.stringify({ error: { message: "unavailable" } }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const budget = builderBudget(85_000, 2, 75_000, [primaryProfile]);
      await assert.rejects(
        () => ask(testScope, { task: "single-profile" }, 0, 256, new AbortController().signal, "course-proposal", budget, testSchema, (v) => v),
        (error: unknown) => {
          assert.ok(error instanceof OuError);
          assert.equal(error.kind, "unavailable");
          return true;
        },
      );
      assert.equal(calls, 1, "single-profile unavailable must not retry without alternate");
    }
  } finally {
    globalThis.fetch = origFetch;
  }
}

testGenerationPlanOrdering();
await testSameRequestFailoverForEligibleErrors();
await testTimeoutReservationAndFailover();
await testNonFailoverErrorsNeverFailOver();
await testSameRequestRepairRoutingAndItemLimit();

console.log("Verified builder fallback ordering (revertsToPrimaryOnAttempt4=false), failover timeout reservation, same-request cross-profile failover, non-failover guardrails, and repair routing.");
