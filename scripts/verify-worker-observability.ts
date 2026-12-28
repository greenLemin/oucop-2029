import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const distServerDir = path.join(rootDir, "dist", "server");
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function collectWorkerModules(dir: string) {
  const modules: Array<{ type: "ESModule" | "CompiledWasm" | "Data"; path: string }> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      modules.push(...collectWorkerModules(full));
    } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      modules.push({ type: "ESModule", path: full });
    } else if (entry.name.endsWith(".wasm")) {
      modules.push({ type: "CompiledWasm", path: full });
    }
  }
  return modules;
}

async function runWorkerObservabilityTests() {
  assert.ok(
    existsSync(path.join(distServerDir, "index.js")),
    `Built worker not found at ${distServerDir}. Run "npm run build" first.`,
  );

  let failAuthWithStatus: number | null = null;
  let failRestCoursesWithStatus: number | null = null;
  let failRpcWithStatus: number | null = null;
  let dropAuthConnections = false;

  const mockSupabase = http.createServer(async (req, res) => {
    if (dropAuthConnections) {
      req.socket.destroy();
      return;
    }
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/rest/v1/courses" && failRestCoursesWithStatus !== null) {
      res.writeHead(failRestCoursesWithStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "supabase down internal-secret-xyz" }));
      return;
    }
    if (reqUrl.pathname.startsWith("/rest/v1/rpc/") && failRpcWithStatus !== null) {
      res.writeHead(failRpcWithStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "rpc unavailable" }));
      return;
    }
    if (failAuthWithStatus !== null) {
      res.writeHead(failAuthWithStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ msg: "upstream auth outage" }));
      return;
    }
    if (reqUrl.pathname === "/auth/v1/user") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({}));
  });

  await new Promise<void>((resolve) => mockSupabase.listen(0, "127.0.0.1", resolve));
  const address = mockSupabase.address();
  assert.ok(address && typeof address === "object");
  const mockSupabaseUrl = `http://127.0.0.1:${address.port}`;

  const modules = collectWorkerModules(distServerDir);
  modules.sort((a, b) => {
    const aEntry = a.path === path.join(distServerDir, "index.js") ? 0 : 1;
    const bEntry = b.path === path.join(distServerDir, "index.js") ? 0 : 1;
    return aEntry - bEntry;
  });

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modulesRoot: distServerDir,
      modules,
      compatibilityDate: "2026-05-15",
      compatibilityFlags: ["nodejs_compat"],
      r2Buckets: ["COURSE_PDFS"],
      bindings: {
        SUPABASE_URL: mockSupabaseUrl,
        SUPABASE_SECRET_KEY: "test-secret-key",
        SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
        APP_VERSION: "2026.12.28-test",
      },
    }),
  );

  try {
    const workerUrl = await mf.ready;
    const workerOrigin = workerUrl.origin;

    // 1. GET /api/session generates UUID v4 X-Request-Id when omitted
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/api/session`);
      assert.equal(res.status, 200);
      const reqId = res.headers.get("x-request-id");
      assert.ok(reqId, "GET /api/session must return X-Request-Id header");
      assert.match(reqId, UUID_V4_RE, "generated X-Request-Id must be UUID v4");
      assert.deepEqual(await res.json(), { signedIn: false });
    }

    // 2. GET /api/session propagates valid inbound X-Request-Id
    {
      const inbound = "ops_trace-2026.01";
      const res = await mf.dispatchFetch(`${workerOrigin}/api/session`, {
        headers: {
          "X-Request-Id": inbound,
          "cf-ray": "a70d3db62da6f689-CMH",
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-request-id"), inbound);
    }

    // 3. GET /api/session sanitizes invalid inbound X-Request-Id by replacing with UUID v4
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/api/session`, {
        headers: {
          "X-Request-Id": "invalid/id with spaces!",
        },
      });
      assert.equal(res.status, 200);
      const reqId = res.headers.get("x-request-id");
      assert.ok(reqId);
      assert.match(reqId, UUID_V4_RE);
      assert.notEqual(reqId, "invalid/id with spaces!");
    }

    // 4. GET /signin and POST /signin (auth outage redirect) propagate X-Request-Id
    {
      const getRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        headers: { "X-Request-Id": "signin-get-1" },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get("x-request-id"), "signin-get-1");

      failAuthWithStatus = 503;
      const postRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Request-Id": "signin-post-503",
        },
        body: "email=student@ou.edu&password=Password123!&action=login",
      });
      assert.equal(postRes.status, 303);
      assert.equal(postRes.headers.get("location"), "/signin?error=unavailable");
      assert.equal(postRes.headers.get("x-request-id"), "signin-post-503");
      failAuthWithStatus = null;
    }

    // 5. POST /signout propagates X-Request-Id even when upstream drops connection
    {
      dropAuthConnections = true;
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_access=tok1; oucop_refresh=ref1",
          "X-Request-Id": "signout-drop-1",
        },
      });
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("x-request-id"), "signout-drop-1");
      dropAuthConnections = false;
    }

    // 6. Concurrent requests maintain isolated X-Request-Id headers
    {
      const ids = ["conc-req-1", "conc-req-2", "conc-req-3", "conc-req-4"];
      const responses = await Promise.all(
        ids.map((id, idx) =>
          mf.dispatchFetch(
            `${workerOrigin}${idx % 2 === 0 ? "/api/session" : "/signin"}`,
            { headers: { "X-Request-Id": id } },
          ),
        ),
      );
      for (let i = 0; i < ids.length; i += 1) {
        assert.equal(responses[i].headers.get("x-request-id"), ids[i]);
      }
    }

    // 7. GET and HEAD /api/health return 200 JSON with Cache-Control: no-store and zero DB calls
    {
      failRestCoursesWithStatus = 503;
      const getRes = await mf.dispatchFetch(`${workerOrigin}/api/health`);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get("cache-control"), "no-store");
      const healthBody = (await getRes.json()) as Record<string, unknown>;
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.status, "ok");
      assert.equal(healthBody.version, "2026.12.28-test");
      assert.equal(typeof healthBody.timestamp, "string");

      const headRes = await mf.dispatchFetch(`${workerOrigin}/api/health`, {
        method: "HEAD",
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("cache-control"), "no-store");
      assert.equal(await headRes.text(), "");
      failRestCoursesWithStatus = null;
    }

    // 8. GET /api/ready returns 200 when Supabase & R2 respond, and 503 redacted JSON when degraded
    {
      const okRes = await mf.dispatchFetch(`${workerOrigin}/api/ready`);
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get("cache-control"), "no-store");
      const okBody = (await okRes.json()) as {
        ok: boolean;
        status: string;
        checks: { supabase: { ok: boolean; status: string }; r2: { ok: boolean; status: string } };
      };
      assert.equal(okBody.ok, true);
      assert.equal(okBody.status, "ready");
      assert.deepEqual(okBody.checks, {
        supabase: { ok: true, status: "ok" },
        r2: { ok: true, status: "ok" },
      });

      failRestCoursesWithStatus = 503;
      const degradedRes = await mf.dispatchFetch(`${workerOrigin}/api/ready`);
      assert.equal(degradedRes.status, 503);
      assert.equal(degradedRes.headers.get("cache-control"), "no-store");
      const degradedText = await degradedRes.text();
      assert.ok(!degradedText.includes("internal-secret-xyz"));
      const degradedBody = JSON.parse(degradedText) as typeof okBody;
      assert.equal(degradedBody.ok, false);
      assert.equal(degradedBody.status, "degraded");
      assert.deepEqual(degradedBody.checks, {
        supabase: { ok: false, status: "error" },
        r2: { ok: true, status: "ok" },
      });
      failRestCoursesWithStatus = null;
    }

    // 9. scheduled() records exception outcome when runStorageGc finishes with errors > 0
    {
      failRpcWithStatus = 500;
      const fetcher = await mf.getWorker();
      const scheduledRes = await fetcher.scheduled({ cron: "0 * * * *" });
      assert.equal(
        scheduledRes.outcome,
        "exception",
        "scheduled() must throw so Cloudflare Cron records failure when storage GC has errors",
      );
      failRpcWithStatus = null;
    }

    console.log(
      "All built-Worker X-Request-Id, /api/health, /api/ready, and scheduled() fail-fast checks passed.",
    );
  } finally {
    await mf.dispose();
    await new Promise<void>((resolve) => mockSupabase.close(() => resolve()));
  }
}

await runWorkerObservabilityTests();
