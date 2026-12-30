import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

export const E2E_TEST_USER = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "e2e-student@ouhsc.edu",
  password: "e2e-password-123!",
  accessToken: "e2e-mock-access-token",
  refreshToken: "e2e-mock-refresh-token",
};

export const E2E_LITELLM_API_KEY = "e2e-mock-litellm-key";

const STUDY_MIGRATIONS = [
  "202612180002_study.sql",
  "202612180007_ai_admission_and_study_batch.sql",
  "202612180017_finals_custom_exams_summary_json.sql",
  "202612180021_scoped_study_batch_locks_and_rate_rpc.sql",
  "202612180022_study_indexes.sql",
  "202612180023_chat_quota_scope_and_batch_gate.sql",
  "202612180024_tutor_import_rpc_and_attachment_index.sql",
  "202612180025_finals_custom_exams_dedup_json.sql",
  "202612180027_finals_question_reports_note.sql",
];

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function capabilityFingerprint(parts) {
  return sha256Hex(JSON.stringify([E2E_LITELLM_API_KEY, ...parts]));
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function parseEqParam(searchParams, key) {
  const raw = searchParams.get(key);
  if (!raw) return null;
  return raw.startsWith("eq.") ? raw.slice(3) : raw;
}

export async function startMockSupabaseServer(port = 0) {
  const pg = new PGlite();
  await pg.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role;
  `);

  for (const migration of STUDY_MIGRATIONS) {
    const sql = await readFile(
      path.join(repoRoot, "supabase", "migrations", migration),
      "utf8",
    );
    await pg.exec(sql);
  }

  // Seed verified chat model capability so ChatDesk works completely offline.
  const now = Date.now();
  const deepseekAlias = "DeepSeek V4 Flash 1017";
  const deepseekFp = capabilityFingerprint([deepseekAlias]);
  await pg.query(
    `INSERT INTO study.chat_capabilities (key, fingerprint, payload, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (key) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
    [
      "deepseek",
      deepseekFp,
      JSON.stringify({
        efforts: ["off", "low", "high", "max"],
        media: ["image"],
        usage: true,
      }),
      now,
    ],
  );

  // Cache course JSON data lazily for PostgREST catalog routes.
  const courseDataCache = new Map();
  async function loadCourseJson(courseId) {
    if (!courseId || !/^[a-z0-9-]+$/.test(courseId)) return null;
    if (courseDataCache.has(courseId)) return courseDataCache.get(courseId);
    try {
      const raw = await readFile(
        path.join(repoRoot, "data", `${courseId}.json`),
        "utf8",
      );
      const parsed = JSON.parse(raw);
      courseDataCache.set(courseId, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  const userObject = {
    id: E2E_TEST_USER.id,
    aud: "authenticated",
    role: "authenticated",
    email: E2E_TEST_USER.email,
    email_confirmed_at: "2026-01-01T00:00:00Z",
    app_metadata: { provider: "email", oucop_admin: true },
    user_metadata: {},
    created_at: "2026-01-01T00:00:00Z",
  };

  const sessionPayload = {
    access_token: E2E_TEST_USER.accessToken,
    refresh_token: E2E_TEST_USER.refreshToken,
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    token_type: "bearer",
    user: userObject,
  };

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;
      const method = (req.method ?? "GET").toUpperCase();
      const rawBody = method === "GET" || method === "HEAD" ? "" : await readBody(req);

      // --- Auth endpoints (/auth/v1/*) ---
      if (pathname === "/auth/v1/token" && method === "POST") {
        const grantType = reqUrl.searchParams.get("grant_type") ?? "password";
        const body = rawBody ? JSON.parse(rawBody) : {};
        if (grantType === "refresh_token") {
          if (body.refresh_token === E2E_TEST_USER.refreshToken) {
            return sendJson(res, 200, sessionPayload);
          }
          return sendJson(res, 400, {
            error: "invalid_grant",
            error_description: "Invalid refresh token",
          });
        }
        if (
          body.email === E2E_TEST_USER.email &&
          body.password === E2E_TEST_USER.password
        ) {
          return sendJson(res, 200, sessionPayload);
        }
        return sendJson(res, 400, {
          error: "invalid_grant",
          error_description: "Invalid login credentials",
        });
      }

      if (pathname === "/auth/v1/user" && method === "GET") {
        const authHeader = req.headers.authorization ?? "";
        if (authHeader === `Bearer ${E2E_TEST_USER.accessToken}`) {
          return sendJson(res, 200, userObject);
        }
        return sendJson(res, 401, { message: "Invalid JWT" });
      }

      if (pathname === "/auth/v1/logout" && method === "POST") {
        res.writeHead(204);
        res.end();
        return;
      }

      // --- Study & RPC endpoints (/rest/v1/rpc/*) ---
      if (pathname === "/rest/v1/rpc/study_batch" && method === "POST") {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const statements = Array.isArray(body.statements) ? body.statements : [];
        const lockKeys = Array.isArray(body.lock_keys) ? body.lock_keys : null;
        const gate = body.gate ?? null;
        try {
          const result = await pg.query(
            "SELECT public.study_batch($1::jsonb, $2::text[], $3::jsonb) AS out",
            [JSON.stringify(statements), lockKeys, gate ? JSON.stringify(gate) : null],
          );
          return sendJson(res, 200, result.rows[0]?.out ?? []);
        } catch (err) {
          return sendJson(res, 400, {
            code: err?.code ?? "P0001",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (pathname === "/rest/v1/rpc/import_tutor_threads" && method === "POST") {
        const body = rawBody ? JSON.parse(rawBody) : {};
        try {
          const result = await pg.query(
            `SELECT public.import_tutor_threads($1::text[], $2::text[], $3::text, $4::bigint, $5::bigint, $6::jsonb) AS out`,
            [
              body.p_lock_keys ?? [],
              body.p_guest_owners ?? [],
              body.p_target_owner ?? E2E_TEST_USER.id,
              body.p_now ?? Date.now(),
              body.p_max_threads ?? 200,
              JSON.stringify(body.p_limits ?? {}),
            ],
          );
          return sendJson(res, 200, result.rows[0]?.out ?? { imported: 0, threads: 0, skills: 0 });
        } catch (err) {
          return sendJson(res, 400, {
            code: err?.code ?? "P0001",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (pathname === "/rest/v1/rpc/admit_rate_scopes" && method === "POST") {
        return sendJson(res, 200, { admitted: true });
      }

      if (pathname === "/rest/v1/rpc/admit_ai_call" && method === "POST") {
        return sendJson(res, 200, {
          admitted: true,
          lease_id: crypto.randomUUID(),
          retry_after_ms: 0,
        });
      }

      if (pathname === "/rest/v1/rpc/release_ai_call" && method === "POST") {
        return sendJson(res, 200, { released: true });
      }

      if (pathname === "/rest/v1/rpc/course_question_bank" && method === "POST") {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const data = await loadCourseJson(body.course_id);
        if (!data) return sendJson(res, 200, { exams: {}, drills: [] });
        const exams = body.exam_version
          ? { [body.exam_version]: data.exams?.[body.exam_version] ?? [] }
          : (data.exams ?? {});
        return sendJson(res, 200, { exams, drills: data.drills ?? [] });
      }

      if (pathname === "/rest/v1/rpc/course_is_shared_question" && method === "POST") {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const data = await loadCourseJson(body.course_id);
        if (!data) return sendJson(res, 200, false);
        const allIds = new Set([
          ...Object.values(data.exams ?? {}).flat().map((q) => q.id),
          ...(data.drills ?? []).map((q) => q.id),
        ]);
        return sendJson(res, 200, allIds.has(body.question_id));
      }

      if (pathname === "/rest/v1/rpc/course_drill_ids" && method === "POST") {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const data = await loadCourseJson(body.course_id);
        return sendJson(res, 200, (data?.drills ?? []).map((q) => q.id));
      }

      if (pathname === "/rest/v1/rpc/corpus_pages_by_keys" && method === "POST") {
        return sendJson(res, 200, []);
      }

      // --- Catalog REST tables (/rest/v1/*) ---
      if (pathname === "/rest/v1/practice_questions" && method === "GET") {
        const courseId = parseEqParam(reqUrl.searchParams, "course");
        const versionFilter = parseEqParam(reqUrl.searchParams, "version");
        const data = await loadCourseJson(courseId);
        if (!data) return sendJson(res, 200, []);
        const rows = Object.entries(data.exams ?? {})
          .filter(([v]) => !versionFilter || v === versionFilter)
          .flatMap(([version, questions]) =>
            questions.map((payload, idx) => ({
              course: courseId,
              id: payload.id,
              version,
              position: idx,
              payload,
            })),
          );
        return sendJson(res, 200, rows);
      }

      if (pathname === "/rest/v1/drills" && method === "GET") {
        const courseId = parseEqParam(reqUrl.searchParams, "course");
        const data = await loadCourseJson(courseId);
        if (!data) return sendJson(res, 200, []);
        const rows = (data.drills ?? []).map((payload, idx) => ({
          course: courseId,
          id: payload.id,
          position: idx,
          payload,
        }));
        return sendJson(res, 200, rows);
      }

      if (
        (pathname === "/rest/v1/pages" ||
          pathname === "/rest/v1/courses" ||
          pathname === "/rest/v1/documents") &&
        method === "GET"
      ) {
        return sendJson(res, 200, []);
      }

      // --- Offline mock LLM SSE endpoint (/mock-llm/v1/chat/completions) ---
      if (pathname === "/mock-llm/v1/chat/completions" && method === "POST") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const chunk1 = JSON.stringify({
          id: "chatcmpl-e2e",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: deepseekAlias,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "Offline mock response received." },
              finish_reason: null,
            },
          ],
        });
        const chunk2 = JSON.stringify({
          id: "chatcmpl-e2e",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: deepseekAlias,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
        });
        res.write(`data: ${chunk1}\n\n`);
        res.write(`data: ${chunk2}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // --- E2E test-only control helpers (/__e2e__/*) ---
      if (pathname === "/__e2e__/set-attempt-deadline" && method === "POST") {
        const body = rawBody ? JSON.parse(rawBody) : {};
        const result = await pg.query(
          "UPDATE study.finals_attempts SET deadline = $1 WHERE id = $2 RETURNING id, deadline, submitted_at",
          [body.deadline, body.attemptId],
        );
        return sendJson(res, 200, { updated: result.rows });
      }

      if (pathname === "/__e2e__/attempts" && method === "GET") {
        const userId = reqUrl.searchParams.get("userId") ?? E2E_TEST_USER.id;
        const result = await pg.query(
          "SELECT id, course, version, mode, deadline, submitted_at, score, state FROM study.finals_attempts WHERE user_id = $1 ORDER BY updated_at DESC",
          [userId],
        );
        return sendJson(res, 200, { attempts: result.rows });
      }

      return sendJson(res, 404, {
        error: `Unexpected mock Supabase path: ${method} ${pathname}`,
      });
    } catch (error) {
      return sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await pg.close();
    },
  };
}
