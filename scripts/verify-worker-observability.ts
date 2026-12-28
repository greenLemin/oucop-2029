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
  let dropAuthConnections = false;

  const mockSupabase = http.createServer(async (req, res) => {
    if (dropAuthConnections) {
      req.socket.destroy();
      return;
    }
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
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
        CF_VERSION_METADATA: {
          id: "00000000-1111-4222-8333-444455556666",
          tag: "test",
          timestamp: "2026-12-28T00:00:00Z",
        },
        SUPABASE_URL: mockSupabaseUrl,
        SUPABASE_SECRET_KEY: "test-secret-key",
        SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
      },
    }),
  );

  try {
    const workerUrl = await mf.ready;
    const workerOrigin = workerUrl.origin;

    // 1. GET /api/session generates UUID v4 X-Request-Id and includes security + version headers
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/api/session`);
      assert.equal(res.status, 200);
      const reqId = res.headers.get("x-request-id");
      assert.ok(reqId, "GET /api/session must return X-Request-Id header");
      assert.match(reqId, UUID_V4_RE, "generated X-Request-Id must be UUID v4");
      assert.match(
        res.headers.get("x-app-version") ?? "",
        /^[0-9a-f]{7}$/,
        "GET /api/session must return 7-char hex X-App-Version header",
      );
      assert.equal(
        res.headers.get("x-worker-version"),
        "00000000-1111-4222-8333-444455556666",
        "GET /api/session must return CF_VERSION_METADATA.id in X-Worker-Version",
      );
      assert.ok(res.headers.get("content-security-policy"), "CSP header required");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(
        res.headers.get("referrer-policy"),
        "strict-origin-when-cross-origin",
      );
      assert.deepEqual(await res.json(), { signedIn: false });
    }

    // 1b. GET / and GET /signout include security + version headers; GET /signout returns 405 Allow: POST
    {
      const rootRes = await mf.dispatchFetch(`${workerOrigin}/`);
      assert.equal(rootRes.status, 200);
      assert.match(rootRes.headers.get("x-app-version") ?? "", /^[0-9a-f]{7}$/);
      assert.equal(
        rootRes.headers.get("x-worker-version"),
        "00000000-1111-4222-8333-444455556666",
      );
      assert.equal(rootRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(rootRes.headers.get("x-frame-options"), "DENY");

      const signoutGet = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "GET",
        redirect: "manual",
      });
      assert.equal(signoutGet.status, 405);
      assert.equal(signoutGet.headers.get("allow"), "POST");
      assert.equal(signoutGet.headers.get("set-cookie"), null);
      assert.match(signoutGet.headers.get("x-app-version") ?? "", /^[0-9a-f]{7}$/);
      assert.equal(
        signoutGet.headers.get("x-worker-version"),
        "00000000-1111-4222-8333-444455556666",
      );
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

    console.log(
      "All built-Worker X-Request-Id propagation, sanitization, auth error, and concurrent isolation checks passed.",
    );
  } finally {
    await mf.dispose();
    await new Promise<void>((resolve) => mockSupabase.close(() => resolve()));
  }
}

await runWorkerObservabilityTests();
