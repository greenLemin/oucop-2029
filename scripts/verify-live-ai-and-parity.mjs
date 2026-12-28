import { spawnSync } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createAuthClient,
  createPostgrestClient,
} from "./migration/supabase-clients.mjs";
import {
  PRODUCTION_ORIGIN,
  verificationTarget,
} from "./migration/verification-target.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const R2_LIFECYCLE_SCRIPT = path.join(
  REPO_ROOT,
  "scripts",
  "verify-r2-lifecycle.mjs",
);

export const DEFAULT_COURSE = "pharmacokinetics";
export const DEFAULT_LECTURES = Object.freeze(["Vancomycin", "Warfarin PK"]);
export const DEFAULT_QUESTION_COUNT = 4;
export const MIN_QUESTION_COUNT = 2;
export const MAX_QUESTION_COUNT = 4;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const BUILDER_PROBE_MIN_TIMEOUT_MS = 170_000;
const MAX_ADVANCE_STEPS = 20;
const TUTOR_CHAT_PROMPT =
  "In one concise paragraph, explain how loading dose relates to volume of distribution in pharmacokinetics.";

function printUsage() {
  console.log(`Usage: node scripts/verify-live-ai-and-parity.mjs [options]

Options:
  --base-url=<url>            Target origin (default: ${PRODUCTION_ORIGIN})
  --course=<id>               Course ID for AI canaries (default: ${DEFAULT_COURSE})
  --lectures=<a,b>            Comma-separated lecture names (at least 2; default: ${DEFAULT_LECTURES.join(",")})
  --question-count=<2..4>     Bounded question count for custom exam canary (default: ${DEFAULT_QUESTION_COUNT})
  --timeout-ms=<ms>           Per-request timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  --promote-canary            Invoke POST /api/finals-admin?action=builder-probe across cycles 1..3
  --probe-profile=<name>      Builder probe profile: primary or alternate (default: primary)
  --json-only                 Emit only the structured JSON report to stdout
  --strict                    Exit non-zero if any check is skipped
  -h, --help                  Show this help message

Environment:
  BASE_URL                    Default target origin when --base-url is omitted
  CLOUDFLARE_API_TOKEN        Enables live R2 lifecycle verification on course-pdfs
  CLOUDFLARE_ACCOUNT_ID       Enables live R2 lifecycle verification on course-pdfs
  CANARY_EMAIL                Dedicated canary/owner account email for authenticated AI checks
  CANARY_PASSWORD             Dedicated canary/owner account password
  OWNER_EMAIL                 Fallback owner account email if CANARY_EMAIL is unset
  OWNER_PASSWORD              Fallback owner account password if CANARY_PASSWORD is unset
  SUPABASE_URL                Optional: creates & deletes an ephemeral canary account if CANARY_EMAIL is unset
  SUPABASE_SECRET_KEY         Optional: Supabase service-role key for ephemeral canary lifecycle`);
}

function parsePositiveInt(raw, label) {
  if (!/^[1-9]\d*$/.test(String(raw ?? "").trim())) {
    throw new Error(`${label} must be a positive integer, received "${raw}".`);
  }
  return Number.parseInt(String(raw).trim(), 10);
}

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  let baseUrl = env?.BASE_URL?.trim() || PRODUCTION_ORIGIN;
  let course = DEFAULT_COURSE;
  let lectures = [...DEFAULT_LECTURES];
  let questionCount = DEFAULT_QUESTION_COUNT;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let timeoutExplicit = false;
  let promoteCanary = false;
  let probeProfile = "primary";
  let jsonOnly = false;
  let strict = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      return null;
    }
    if (arg === "--promote-canary") {
      promoteCanary = true;
      continue;
    }
    if (arg === "--json-only") {
      jsonOnly = true;
      continue;
    }
    if (arg === "--strict") {
      strict = true;
      continue;
    }
    if (arg.startsWith("--base-url=")) {
      baseUrl = arg.slice("--base-url=".length).trim();
      continue;
    }
    if (arg === "--base-url") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --base-url.");
      }
      baseUrl = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith("--course=")) {
      course = arg.slice("--course=".length).trim();
      continue;
    }
    if (arg === "--course") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --course.");
      }
      course = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith("--lectures=")) {
      lectures = arg
        .slice("--lectures=".length)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      continue;
    }
    if (arg === "--lectures") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --lectures.");
      }
      lectures = next
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      i += 1;
      continue;
    }
    if (arg.startsWith("--question-count=")) {
      questionCount = parsePositiveInt(
        arg.slice("--question-count=".length),
        "--question-count",
      );
      continue;
    }
    if (arg === "--question-count") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --question-count.");
      }
      questionCount = parsePositiveInt(next, "--question-count");
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = parsePositiveInt(
        arg.slice("--timeout-ms=".length),
        "--timeout-ms",
      );
      timeoutExplicit = true;
      continue;
    }
    if (arg === "--timeout-ms") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --timeout-ms.");
      }
      timeoutMs = parsePositiveInt(next, "--timeout-ms");
      timeoutExplicit = true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--probe-profile=")) {
      probeProfile = arg.slice("--probe-profile=".length).trim();
      continue;
    }
    if (arg === "--probe-profile") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --probe-profile.");
      }
      probeProfile = next.trim();
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid --base-url "${baseUrl}".`);
  }
  if (
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    parsedUrl.pathname !== "/" ||
    parsedUrl.search !== "" ||
    parsedUrl.hash !== ""
  ) {
    throw new Error(
      `--base-url must be a clean origin without credentials, path, query, or hash: "${baseUrl}".`,
    );
  }
  const validatedOrigin = verificationTarget(parsedUrl.origin);

  if (!course) {
    throw new Error("--course must be non-empty.");
  }
  if (lectures.length < 2) {
    throw new Error(
      `--lectures must specify at least 2 lectures (received ${lectures.length}).`,
    );
  }
  if (
    questionCount < MIN_QUESTION_COUNT ||
    questionCount > MAX_QUESTION_COUNT
  ) {
    throw new Error(
      `--question-count must be between ${MIN_QUESTION_COUNT} and ${MAX_QUESTION_COUNT} to bound AI token cost (received ${questionCount}).`,
    );
  }
  if (probeProfile !== "primary" && probeProfile !== "alternate") {
    throw new Error(
      `--probe-profile must be "primary" or "alternate" (received "${probeProfile}").`,
    );
  }

  return {
    baseUrl: validatedOrigin,
    course,
    lectures,
    questionCount,
    timeoutMs,
    timeoutExplicit,
    promoteCanary,
    probeProfile,
    jsonOnly,
    strict,
  };
}

export function collectSecrets(env = process.env, extra = []) {
  const secretKeys = [
    "CLOUDFLARE_API_TOKEN",
    "SUPABASE_SECRET_KEY",
    "SUPABASE_DB_PASSWORD",
    "SUPABASE_DB_URL",
    "SUPABASE_ACCESS_TOKEN",
    "CANARY_PASSWORD",
    "OWNER_PASSWORD",
    "STUDY_AI_API_KEY",
  ];
  const values = [];
  for (const key of secretKeys) {
    const value = env?.[key];
    if (typeof value === "string" && value.trim().length > 0) {
      values.push(value.trim());
    }
  }
  for (const value of extra) {
    if (typeof value === "string" && value.trim().length > 0) {
      values.push(value.trim());
    }
  }
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

export function redactSecrets(input, secrets = []) {
  if (typeof input !== "string" || input.length === 0) {
    return "";
  }
  let sanitized = input
    .replace(/(oucop_(?:access|refresh|guest)=)[^;\s"']+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/(sb_secret_)[A-Za-z0-9._-]+/gi, "$1[REDACTED]")
    .replace(/(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, "[REDACTED_JWT]");

  for (const secret of secrets) {
    if (secret.length >= 4) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }
  return sanitized;
}

function summarizeError(error, secrets) {
  const raw =
    error instanceof Error ? error.message : String(error ?? "Unknown error");
  return redactSecrets(raw, secrets).slice(0, 400);
}

async function timedFetch(fetchImpl, url, init, timeoutMs) {
  const signal = init?.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  return fetchImpl(url, { ...init, signal });
}

function extractCookies(response) {
  const setCookies =
    typeof response.headers?.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  return setCookies
    .map((entry) => entry.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

export async function signInWithCredentials({
  baseUrl,
  email,
  password,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const response = await timedFetch(
    fetchImpl,
    `${baseUrl}/signin`,
    {
      method: "POST",
      redirect: "manual",
      headers: {
        origin: baseUrl,
      },
      body: new URLSearchParams({
        email,
        password,
        action: "login",
      }),
    },
    timeoutMs,
  );
  if (response.status !== 303) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Canary sign-in failed with HTTP ${response.status}${body ? `: ${body.slice(0, 120)}` : ""}`,
    );
  }
  const cookie = extractCookies(response);
  if (!cookie) {
    throw new Error("Canary sign-in succeeded without setting session cookies.");
  }
  return cookie;
}

export async function signOutSession({
  baseUrl,
  cookie,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  if (!cookie) return;
  try {
    await timedFetch(
      fetchImpl,
      `${baseUrl}/signout`,
      {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie,
          origin: baseUrl,
        },
      },
      Math.min(timeoutMs, 15_000),
    );
  } catch {
    // Best-effort sign-out during cleanup.
  }
}

export async function authenticateCanary({
  baseUrl,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  needsAdmin = false,
  fetchImpl = fetch,
}) {
  const email = env?.CANARY_EMAIL?.trim() || env?.OWNER_EMAIL?.trim() || "";
  const password =
    env?.CANARY_PASSWORD?.trim() || env?.OWNER_PASSWORD?.trim() || "";

  if (email && password) {
    const cookie = await signInWithCredentials({
      baseUrl,
      email,
      password,
      timeoutMs,
      fetchImpl,
    });
    return {
      mode: env?.CANARY_EMAIL?.trim() ? "canary-account" : "owner-account",
      cookie,
      cleanup: async () => {
        await signOutSession({ baseUrl, cookie, timeoutMs, fetchImpl });
      },
    };
  }

  const supabaseUrl = env?.SUPABASE_URL?.trim() || "";
  const supabaseKey = env?.SUPABASE_SECRET_KEY?.trim() || "";
  if (!supabaseUrl || !supabaseKey) {
    return null;
  }

  const auth = createAuthClient(supabaseUrl, supabaseKey);
  const rest = createPostgrestClient(supabaseUrl, supabaseKey);
  const ephemeralEmail = `live-parity-${crypto.randomUUID()}@example.com`;
  const ephemeralPassword = `${crypto.randomUUID()}A3!`;
  const created = await auth.admin.createUser({
    email: ephemeralEmail,
    password: ephemeralPassword,
    email_confirm: true,
    ...(needsAdmin ? { app_metadata: { oucop_admin: true } } : {}),
  });
  if (created.error || !created.data?.user?.id) {
    throw new Error(
      `Failed to provision ephemeral canary user: ${created.error?.message ?? "unknown error"}`,
    );
  }
  const userId = created.data.user.id;
  let cookie = "";
  const cleanup = async () => {
    await signOutSession({ baseUrl, cookie, timeoutMs, fetchImpl });
    const tables = [
      "finals_review_state",
      "finals_attempts",
      "finals_custom_exams",
      "finals_study_items",
      "finals_ai_calls",
    ];
    const statements = tables.map((table) => ({
      query: `DELETE FROM ${table} WHERE user_id=($1->>0)`,
      args: [userId],
    }));
    const cleanupErrors = [];
    try {
      const batchResult = await rest.rpc("study_batch", { statements });
      if (batchResult.error) {
        cleanupErrors.push(`study_batch cleanup failed: ${batchResult.error.message}`);
      }
    } catch (error) {
      cleanupErrors.push(
        `study_batch cleanup threw: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      const removed = await auth.admin.deleteUser(userId);
      if (removed.error) {
        cleanupErrors.push(`deleteUser failed: ${removed.error.message}`);
      }
    } catch (error) {
      cleanupErrors.push(
        `deleteUser threw: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (cleanupErrors.length > 0) {
      throw new Error(cleanupErrors.join("; "));
    }
  };

  try {
    cookie = await signInWithCredentials({
      baseUrl,
      email: ephemeralEmail,
      password: ephemeralPassword,
      timeoutMs,
      fetchImpl,
    });
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }

  return {
    mode: "ephemeral-supabase-user",
    cookie,
    cleanup,
  };
}

export function runR2LifecycleCheck({
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  runProcess = spawnSync,
  secrets = [],
} = {}) {
  const startedAt = performance.now();
  const hasToken = Boolean(env?.CLOUDFLARE_API_TOKEN?.trim());
  const hasAccount = Boolean(env?.CLOUDFLARE_ACCOUNT_ID?.trim());

  if (!hasToken || !hasAccount) {
    const missing = [];
    if (!hasToken) missing.push("CLOUDFLARE_API_TOKEN");
    if (!hasAccount) missing.push("CLOUDFLARE_ACCOUNT_ID");
    return {
      name: "r2-lifecycle",
      status: "skip",
      elapsedMs: Math.round(performance.now() - startedAt),
      detail: `Skipped live R2 lifecycle check for bucket 'course-pdfs': missing ${missing.join(", ")}.`,
    };
  }

  const result = runProcess(
    process.execPath,
    [R2_LIFECYCLE_SCRIPT, "--live"],
    {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      stdio: "pipe",
      timeout: timeoutMs,
    },
  );
  const elapsedMs = Math.round(performance.now() - startedAt);

  if (result.error) {
    return {
      name: "r2-lifecycle",
      status: "fail",
      elapsedMs,
      detail: summarizeError(result.error, secrets),
    };
  }
  if (result.status !== 0) {
    const combined = [result.stderr, result.stdout]
      .filter(Boolean)
      .join("\n")
      .trim();
    return {
      name: "r2-lifecycle",
      status: "fail",
      elapsedMs,
      detail:
        redactSecrets(combined, secrets).slice(0, 400) ||
        `verify-r2-lifecycle.mjs --live exited with status ${result.status ?? 1}.`,
    };
  }

  return {
    name: "r2-lifecycle",
    status: "pass",
    elapsedMs,
    detail:
      "Live R2 lifecycle verification passed for 'course-pdfs' (1-day AbortIncompleteMultipartUpload active).",
  };
}

function lectureGroupKey(source) {
  const docId = String(source?.documentId ?? "").trim();
  if (!docId) return "";
  const match = /^(l\d+)(?:-|$)/i.exec(docId);
  return match ? match[1].toLowerCase() : docId.toLowerCase();
}

export async function runCustomExamCanary({
  baseUrl,
  course = DEFAULT_COURSE,
  lectures = DEFAULT_LECTURES,
  questionCount = DEFAULT_QUESTION_COUNT,
  cookie,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  secrets = [],
}) {
  const startedAt = performance.now();
  const examEndpoint = `/api/finals/${course}/custom-exams`;
  const attemptEndpoint = `/api/finals/${course}`;
  const customExamId = crypto.randomUUID();
  let created = false;
  let latestRevision = 0;

  async function apiCall(pathname, body, expectedStatus = 200) {
    const response = await timedFetch(
      fetchImpl,
      `${baseUrl}${pathname}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          cookie,
          origin: baseUrl,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      timeoutMs,
    );
    const text = await response.text();
    const expectedList = Array.isArray(expectedStatus)
      ? expectedStatus
      : [expectedStatus];
    if (!expectedList.includes(response.status)) {
      throw new Error(
        `${pathname} returned HTTP ${response.status} (expected ${expectedList.join("/")}): ${text.slice(0, 200)}`,
      );
    }
    return {
      status: response.status,
      data: response.headers.get("content-type")?.includes("application/json")
        ? JSON.parse(text)
        : text,
    };
  }

  let checkError = null;
  let meta;

  try {
    const createRes = await apiCall(
      examEndpoint,
      {
        action: "create",
        id: customExamId,
        title: "Live parity verification canary",
        settings: {
          total: questionCount,
          mode: "exam",
          multipleChoice: questionCount,
          calculations: 0,
          grounded: true,
          focus: { kind: "lectures", ids: lectures },
        },
      },
      201,
    );
    created = true;
    let exam = createRes.data;
    latestRevision = Number(exam?.revision ?? 0);

    for (
      let step = 0;
      step < MAX_ADVANCE_STEPS && exam.status === "building";
      step += 1
    ) {
      const advRes = await apiCall(
        examEndpoint,
        {
          action: "advance",
          id: customExamId,
          revision: latestRevision,
        },
        [200, 202],
      );
      exam = advRes.data;
      if (typeof exam?.revision === "number") {
        latestRevision = exam.revision;
      }
      if (advRes.status === 202 || exam.leaseBusy) {
        const waitMs = Math.min(
          Math.max(Number(exam?.retryAfterMs ?? 1000), 250),
          5000,
        );
        await delay(waitMs);
      }
    }

    if (exam.status !== "ready") {
      throw new Error(
        `Custom exam did not finish building (status=${exam.status}, readyCount=${exam.readyCount ?? 0}, issue=${exam.issue ?? "none"}).`,
      );
    }
    if (exam.readyCount !== questionCount) {
      throw new Error(
        `Expected ${questionCount} ready questions, received ${exam.readyCount}.`,
      );
    }

    const startRes = await apiCall(
      attemptEndpoint,
      {
        action: "start",
        id: crypto.randomUUID(),
        mode: "exam",
        customExamId,
      },
      200,
    );
    const attempt = startRes.data;
    if (
      !Array.isArray(attempt?.questions) ||
      attempt.questions.length !== questionCount
    ) {
      throw new Error(
        `Attempt returned ${attempt?.questions?.length ?? 0} questions (expected ${questionCount}).`,
      );
    }
    const uniqueStems = new Set(attempt.questions.map((q) => q.stem));
    if (uniqueStems.size !== questionCount) {
      throw new Error(
        `Expected ${questionCount} distinct question stems, got ${uniqueStems.size}.`,
      );
    }

    const submitRes = await apiCall(
      attemptEndpoint,
      {
        action: "submit",
        id: attempt.id,
        revision: attempt.revision,
      },
      200,
    );
    const graded = submitRes.data;
    const feedbackItems = Object.values(graded?.feedback ?? {});
    if (feedbackItems.length !== questionCount) {
      throw new Error(
        `Expected ${questionCount} graded feedback items, got ${feedbackItems.length}.`,
      );
    }
    const missingSources = feedbackItems.filter(
      (item) => !Array.isArray(item?.sources) || item.sources.length === 0,
    );
    if (missingSources.length > 0) {
      throw new Error(
        `${missingSources.length} of ${questionCount} questions lacked grounded citations.`,
      );
    }
    const lectureGroups = new Set(
      feedbackItems
        .flatMap((item) => item.sources)
        .map(lectureGroupKey)
        .filter(Boolean),
    );
    if (lectureGroups.size < 2) {
      throw new Error(
        `Expected grounded citations across at least 2 lectures, found only ${lectureGroups.size} (${[...lectureGroups].join(", ") || "none"}).`,
      );
    }

    meta = {
      course,
      questionCount,
      lectureGroups: [...lectureGroups].sort(),
    };
  } catch (error) {
    checkError = error;
  } finally {
    if (created) {
      try {
        try {
          const latest = await apiCall(`${examEndpoint}?id=${customExamId}`, undefined, 200);
          if (typeof latest.data?.revision === "number") {
            latestRevision = latest.data.revision;
          }
        } catch {
          // Use last known revision if refresh fails.
        }
        await apiCall(
          examEndpoint,
          {
            action: "delete",
            id: customExamId,
            revision: latestRevision,
          },
          200,
        );
      } catch (cleanupError) {
        if (!checkError) {
          checkError = new Error(
            `Custom exam passed assertions but cleanup delete failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        }
      }
    }
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  if (checkError) {
    return {
      name: "custom-exam-generation",
      status: "fail",
      elapsedMs,
      detail: summarizeError(checkError, secrets),
    };
  }

  return {
    name: "custom-exam-generation",
    status: "pass",
    elapsedMs,
    detail: `Generated ${questionCount} grounded questions across ${meta.lectureGroups.length} lectures (${meta.lectureGroups.join(", ")}) and deleted canary exam.`,
    meta,
  };
}

export async function parseSseStream(response, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Expected text/event-stream response, received "${contentType}"${body ? `: ${body.slice(0, 140)}` : ""}`,
    );
  }
  if (!response.body) {
    throw new Error("Tutor Chat stream response had no body.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let deltaChunks = 0;
  let streamedText = "";
  let doneMessage = null;
  let streamError = null;
  const eventNames = [];

  const deadline = performance.now() + timeoutMs;

  try {
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new Error(`Tutor Chat SSE stream timed out after ${timeoutMs}ms.`);
      }
      let timer;
      const chunkResult = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(`Tutor Chat SSE stream timed out after ${timeoutMs}ms.`),
              ),
            remaining,
          );
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (chunkResult.done) break;
      buffer += decoder.decode(chunkResult.value, { stream: true });
      buffer = buffer.replace(/\r\n/g, "\n");

      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");

        if (!frame.trim()) continue;
        let eventName = "message";
        const dataLines = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith(":")) continue;
          if (line.startsWith("event:")) {
            eventName = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice("data:".length).trimStart());
          }
        }
        if (dataLines.length === 0) continue;
        const rawData = dataLines.join("\n");
        let payload;
        try {
          payload = JSON.parse(rawData);
        } catch {
          payload = { raw: rawData };
        }
        eventNames.push(eventName);
        if (eventName === "delta" && typeof payload?.text === "string") {
          deltaChunks += 1;
          streamedText += payload.text;
        } else if (eventName === "done") {
          doneMessage = payload?.message ?? payload;
        } else if (eventName === "error") {
          streamError =
            typeof payload?.error === "string"
              ? payload.error
              : JSON.stringify(payload);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  return {
    deltaChunks,
    streamedText,
    doneMessage,
    streamError,
    eventNames,
  };
}

export async function runTutorChatStreamingCanary({
  baseUrl,
  course = DEFAULT_COURSE,
  cookie,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  secrets = [],
}) {
  const startedAt = performance.now();
  const chatBase = `/api/finals/${course}/tutor-chat`;
  const authHeaders = {
    cookie,
    origin: baseUrl,
    "X-Chat-Auth": "signed-in",
  };
  let threadId = null;
  let checkError = null;
  let meta;

  try {
    const modelsRes = await timedFetch(
      fetchImpl,
      `${baseUrl}${chatBase}/models`,
      {
        method: "GET",
        headers: authHeaders,
      },
      timeoutMs,
    );
    if (modelsRes.status !== 200) {
      const body = await modelsRes.text().catch(() => "");
      throw new Error(
        `GET ${chatBase}/models returned HTTP ${modelsRes.status}: ${body.slice(0, 180)}`,
      );
    }
    const modelsPayload = await modelsRes.json();
    const models = Array.isArray(modelsPayload?.models)
      ? modelsPayload.models
      : [];
    const chosen =
      models.find((m) => m?.status === "ready") ??
      models.find((m) => m?.status !== "unavailable") ??
      models[0];
    if (!chosen?.key) {
      throw new Error("No Tutor Chat model available in /models response.");
    }

    const threadRes = await timedFetch(
      fetchImpl,
      `${baseUrl}${chatBase}/threads`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Live parity canary thread" }),
      },
      timeoutMs,
    );
    if (threadRes.status !== 201) {
      const body = await threadRes.text().catch(() => "");
      throw new Error(
        `POST ${chatBase}/threads returned HTTP ${threadRes.status}: ${body.slice(0, 180)}`,
      );
    }
    const threadPayload = await threadRes.json();
    threadId = threadPayload?.thread?.id ?? null;
    if (!threadId) {
      throw new Error("POST /threads did not return a thread ID.");
    }

    const runRes = await timedFetch(
      fetchImpl,
      `${baseUrl}${chatBase}/threads/${threadId}/runs`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          text: TUTOR_CHAT_PROMPT,
          model: chosen.key,
          effort: chosen.defaultEffort ?? "medium",
          preferences: {
            mode: "ask",
            depth: "brief",
            count: 1,
            difficulty: "foundational",
          },
        }),
      },
      timeoutMs,
    );
    if (runRes.status !== 200) {
      const body = await runRes.text().catch(() => "");
      throw new Error(
        `POST ${chatBase}/threads/${threadId}/runs returned HTTP ${runRes.status}: ${body.slice(0, 200)}`,
      );
    }

    const parsed = await parseSseStream(runRes, timeoutMs);
    if (parsed.streamError) {
      throw new Error(`Tutor Chat stream emitted error event: ${parsed.streamError}`);
    }
    if (parsed.deltaChunks < 1) {
      throw new Error("Tutor Chat stream emitted zero delta chunks.");
    }
    const finalText = (parsed.doneMessage?.text ?? parsed.streamedText).trim();
    if (!finalText) {
      throw new Error("Tutor Chat stream completed with empty response text.");
    }
    if (!parsed.doneMessage) {
      throw new Error("Tutor Chat stream closed without emitting a done event.");
    }
    if (
      parsed.doneMessage.status &&
      parsed.doneMessage.status !== "complete"
    ) {
      throw new Error(
        `Tutor Chat stream ended with status="${parsed.doneMessage.status}" instead of "complete".`,
      );
    }

    meta = {
      course,
      model: chosen.key,
      deltaChunks: parsed.deltaChunks,
      responseChars: finalText.length,
    };
  } catch (error) {
    checkError = error;
  } finally {
    if (threadId) {
      try {
        const delRes = await timedFetch(
          fetchImpl,
          `${baseUrl}${chatBase}/threads/${threadId}`,
          {
            method: "DELETE",
            headers: authHeaders,
          },
          Math.min(timeoutMs, 30_000),
        );
        if (delRes.status !== 204 && delRes.status !== 404) {
          const body = await delRes.text().catch(() => "");
          throw new Error(
            `DELETE ${chatBase}/threads/${threadId} returned HTTP ${delRes.status}: ${body.slice(0, 140)}`,
          );
        }
      } catch (cleanupError) {
        if (!checkError) {
          checkError = new Error(
            `Tutor Chat streaming passed but thread cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        }
      }
    }
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  if (checkError) {
    return {
      name: "tutor-chat-streaming",
      status: "fail",
      elapsedMs,
      detail: summarizeError(checkError, secrets),
    };
  }

  return {
    name: "tutor-chat-streaming",
    status: "pass",
    elapsedMs,
    detail: `Streamed ${meta.deltaChunks} chunk(s) (${meta.responseChars} chars) with clean done completion on model '${meta.model}' and deleted canary thread.`,
    meta,
  };
}

export async function runBuilderProbePromotion({
  baseUrl,
  profile = "primary",
  cookie,
  timeoutMs = BUILDER_PROBE_MIN_TIMEOUT_MS,
  fetchImpl = fetch,
  secrets = [],
}) {
  const startedAt = performance.now();
  const cycles = [];

  try {
    for (const cycle of [1, 2, 3]) {
      const pathname = `/api/finals-admin?action=builder-probe&profile=${encodeURIComponent(profile)}&cycle=${cycle}`;
      const response = await timedFetch(
        fetchImpl,
        `${baseUrl}${pathname}`,
        {
          method: "POST",
          headers: {
            cookie,
            origin: baseUrl,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: "{}",
        },
        timeoutMs,
      );
      const text = await response.text();
      if (response.status !== 200) {
        throw new Error(
          `Cycle ${cycle} builder-probe returned HTTP ${response.status}: ${text.slice(0, 200)}`,
        );
      }
      const payload = JSON.parse(text);
      if (payload?.valid !== true) {
        throw new Error(
          `Cycle ${cycle} builder-probe returned valid=${String(payload?.valid)}.`,
        );
      }
      cycles.push({
        cycle,
        streak: Number(payload?.streak ?? 0),
        eligible: Boolean(payload?.eligible),
        elapsedMs: Number(payload?.elapsedMs ?? 0),
      });
    }

    const finalCycle = cycles.at(-1);
    if (!finalCycle || finalCycle.streak < 3 || !finalCycle.eligible) {
      throw new Error(
        `Builder probe completed 3 cycles but did not promote canary (streak=${finalCycle?.streak ?? 0}, eligible=${String(finalCycle?.eligible ?? false)}).`,
      );
    }

    return {
      name: "builder-canary-promotion",
      status: "pass",
      elapsedMs: Math.round(performance.now() - startedAt),
      detail: `Builder probe '${profile}' completed cycles 1-3 (streak=${finalCycle.streak}, eligible=true).`,
      meta: { profile, cycles },
    };
  } catch (error) {
    return {
      name: "builder-canary-promotion",
      status: "fail",
      elapsedMs: Math.round(performance.now() - startedAt),
      detail: summarizeError(error, secrets),
      meta: { profile, cycles },
    };
  }
}

export function formatTextSummary(report) {
  const lines = [
    `Live AI & Parity Verification (${report.target})`,
    `Overall: ${report.ok ? "PASS" : "FAIL"} | pass=${report.summary.pass} fail=${report.summary.fail} skip=${report.summary.skip} | total=${report.totalElapsedMs}ms`,
  ];
  for (const check of report.checks) {
    lines.push(
      `  [${check.status.toUpperCase()}] ${check.name} (${check.elapsedMs}ms) — ${check.detail}`,
    );
  }
  return lines.join("\n");
}

export async function runLiveVerification(
  options,
  {
    env = process.env,
    fetchImpl = fetch,
    runProcess = spawnSync,
    authenticate = authenticateCanary,
  } = {},
) {
  const totalStart = performance.now();
  const secrets = collectSecrets(env);
  const checks = [];

  // 1. Live R2 lifecycle check
  checks.push(
    runR2LifecycleCheck({
      env,
      timeoutMs: options.timeoutMs,
      runProcess,
      secrets,
    }),
  );

  // 2. Authenticate canary/owner session for mutating AI checks
  let session = null;
  let authError = null;
  try {
    session = await authenticate({
      baseUrl: options.baseUrl,
      env,
      timeoutMs: options.timeoutMs,
      needsAdmin: options.promoteCanary,
      fetchImpl,
    });
  } catch (error) {
    authError = error;
  }

  const sessionSecrets = session?.cookie
    ? collectSecrets(env, [session.cookie])
    : secrets;

  try {
    if (authError) {
      const detail = `Canary authentication failed: ${summarizeError(authError, sessionSecrets)}`;
      checks.push({
        name: "custom-exam-generation",
        status: "fail",
        elapsedMs: 0,
        detail,
      });
      checks.push({
        name: "tutor-chat-streaming",
        status: "fail",
        elapsedMs: 0,
        detail,
      });
      if (options.promoteCanary) {
        checks.push({
          name: "builder-canary-promotion",
          status: "fail",
          elapsedMs: 0,
          detail,
        });
      }
    } else if (!session) {
      const skipDetail =
        "Skipped: set CANARY_EMAIL/CANARY_PASSWORD (or OWNER_EMAIL/OWNER_PASSWORD, or SUPABASE_URL/SUPABASE_SECRET_KEY) to run authenticated live AI checks.";
      checks.push({
        name: "custom-exam-generation",
        status: "skip",
        elapsedMs: 0,
        detail: skipDetail,
      });
      checks.push({
        name: "tutor-chat-streaming",
        status: "skip",
        elapsedMs: 0,
        detail: skipDetail,
      });
      if (options.promoteCanary) {
        checks.push({
          name: "builder-canary-promotion",
          status: "skip",
          elapsedMs: 0,
          detail: skipDetail,
        });
      }
    } else {
      checks.push(
        await runCustomExamCanary({
          baseUrl: options.baseUrl,
          course: options.course,
          lectures: options.lectures,
          questionCount: options.questionCount,
          cookie: session.cookie,
          timeoutMs: options.timeoutMs,
          fetchImpl,
          secrets: sessionSecrets,
        }),
      );

      checks.push(
        await runTutorChatStreamingCanary({
          baseUrl: options.baseUrl,
          course: options.course,
          cookie: session.cookie,
          timeoutMs: options.timeoutMs,
          fetchImpl,
          secrets: sessionSecrets,
        }),
      );

      if (options.promoteCanary) {
        const probeTimeout = options.timeoutExplicit
          ? options.timeoutMs
          : Math.max(options.timeoutMs, BUILDER_PROBE_MIN_TIMEOUT_MS);
        checks.push(
          await runBuilderProbePromotion({
            baseUrl: options.baseUrl,
            profile: options.probeProfile,
            cookie: session.cookie,
            timeoutMs: probeTimeout,
            fetchImpl,
            secrets: sessionSecrets,
          }),
        );
      }
    }
  } finally {
    if (session?.cleanup) {
      try {
        await session.cleanup();
      } catch (cleanupError) {
        checks.push({
          name: "canary-session-cleanup",
          status: "fail",
          elapsedMs: 0,
          detail: summarizeError(cleanupError, sessionSecrets),
        });
      }
    }
  }

  const summary = {
    pass: checks.filter((c) => c.status === "pass").length,
    fail: checks.filter((c) => c.status === "fail").length,
    skip: checks.filter((c) => c.status === "skip").length,
  };
  const ok = summary.fail === 0 && (!options.strict || summary.skip === 0);

  return {
    ok,
    target: options.baseUrl,
    timestamp: new Date().toISOString(),
    totalElapsedMs: Math.round(performance.now() - totalStart),
    summary,
    checks,
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  if (!options) {
    process.exit(0);
  }

  const report = await runLiveVerification(options);
  if (!options.jsonOnly) {
    console.log(formatTextSummary(report));
    console.log("");
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
