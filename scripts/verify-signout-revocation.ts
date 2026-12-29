import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const distServerDir = path.join(rootDir, "dist", "server");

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

interface LogoutCall {
  scope: string | null;
  authorization: string | undefined;
}

interface RefreshCall {
  grantType: string | null;
  refreshToken: string | undefined;
}

function assertClearedSessionCookies(setCookies: string[], context: string) {
  assert.equal(
    setCookies.length,
    4,
    `${context}: expected exactly 4 Set-Cookie headers, got ${setCookies.length}`,
  );
  const accessCookie = setCookies.find((c) => c.startsWith("oucop_access="));
  const refreshCookie = setCookies.find((c) => c.startsWith("oucop_refresh="));
  const guestCookie = setCookies.find((c) => c.startsWith("p2_finals_guest="));
  const recoveryCookie = setCookies.find((c) => c.startsWith("oucop_recovery="));
  assert.ok(accessCookie, `${context}: missing oucop_access Set-Cookie`);
  assert.ok(refreshCookie, `${context}: missing oucop_refresh Set-Cookie`);
  assert.ok(guestCookie, `${context}: missing p2_finals_guest Set-Cookie`);
  assert.ok(recoveryCookie, `${context}: missing oucop_recovery Set-Cookie`);
  assert.ok(
    accessCookie.startsWith("oucop_access=;") && accessCookie.includes("Max-Age=0"),
    `${context}: oucop_access must be cleared with Max-Age=0, got: ${accessCookie}`,
  );
  assert.ok(
    refreshCookie.startsWith("oucop_refresh=;") && refreshCookie.includes("Max-Age=0"),
    `${context}: oucop_refresh must be cleared with Max-Age=0, got: ${refreshCookie}`,
  );
  assert.ok(
    guestCookie.startsWith("p2_finals_guest=;") &&
      guestCookie.includes("Path=/api/finals/") &&
      guestCookie.includes("Max-Age=0") &&
      guestCookie.includes("HttpOnly") &&
      guestCookie.includes("Secure") &&
      guestCookie.includes("SameSite=Strict"),
    `${context}: p2_finals_guest must be cleared with Path=/api/finals/ and Max-Age=0, got: ${guestCookie}`,
  );
  assert.ok(
    recoveryCookie.startsWith("oucop_recovery=;") &&
      recoveryCookie.includes("Path=/signin") &&
      recoveryCookie.includes("Max-Age=0"),
    `${context}: oucop_recovery must be cleared with Path=/signin and Max-Age=0, got: ${recoveryCookie}`,
  );
}

async function runSignoutTests() {
  assert.ok(
    existsSync(path.join(distServerDir, "index.js")),
    `Built worker not found at ${distServerDir}. Run "npm run build" first.`,
  );

  const userId = "11111111-1111-4111-8111-111111111111";
  let logoutCalls: LogoutCall[] = [];
  let refreshCalls: RefreshCall[] = [];
  let failLogoutTokens = new Set<string>();
  let dropLogoutTokens = new Set<string>();
  let failAllWithStatus: number | null = null;
  let dropConnections = false;
  let refreshReturnErrorStatus: number | null = null;

  function resetMockState() {
    logoutCalls = [];
    refreshCalls = [];
    failLogoutTokens = new Set();
    dropLogoutTokens = new Set();
    failAllWithStatus = null;
    dropConnections = false;
    refreshReturnErrorStatus = null;
  }

  const mockSupabase = http.createServer(async (req, res) => {
    if (dropConnections) {
      req.socket.destroy();
      return;
    }

    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (failAllWithStatus !== null) {
      res.writeHead(failAllWithStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ msg: "upstream error", error_description: "upstream error" }));
      return;
    }

    if (reqUrl.pathname === "/auth/v1/logout" && req.method === "POST") {
      const authorization = req.headers.authorization;
      const scope = reqUrl.searchParams.get("scope");
      logoutCalls.push({ scope, authorization });

      const bearerToken = authorization?.replace(/^Bearer\s+/i, "") ?? "";
      if (dropLogoutTokens.has(bearerToken)) {
        req.socket.destroy();
        return;
      }
      if (failLogoutTokens.has(bearerToken)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_jwt", message: "JWT expired" }));
        return;
      }

      res.writeHead(204);
      res.end();
      return;
    }

    if (reqUrl.pathname === "/auth/v1/token" && req.method === "POST") {
      const body = JSON.parse(rawBody || "{}") as { refresh_token?: string };
      refreshCalls.push({
        grantType: reqUrl.searchParams.get("grant_type"),
        refreshToken: body.refresh_token,
      });

      if (refreshReturnErrorStatus !== null) {
        res.writeHead(refreshReturnErrorStatus, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "Invalid Refresh Token",
          }),
        );
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "refreshed-access-token",
          refresh_token: "refreshed-refresh-token",
          expires_in: 3600,
          token_type: "bearer",
          user: { id: userId, email: "student@example.edu" },
        }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `unexpected mock path: ${req.method} ${reqUrl.pathname}` }));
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

  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: distServerDir,
    modules,
    compatibilityDate: "2026-05-15",
    compatibilityFlags: ["nodejs_compat"],
    r2Buckets: ["COURSE_PDFS"],
    bindings: {
      SUPABASE_URL: mockSupabaseUrl,
      SUPABASE_SECRET_KEY: "test-secret-key",
      SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
    },
  }));

  try {
    const workerUrl = await mf.ready;
    const workerOrigin = workerUrl.origin;

    // 1. Sign-out with valid oucop_access (+ oucop_refresh): revokes directly, skips refresh
    resetMockState();
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout?return_to=/study`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_access=active-access-token; oucop_refresh=active-refresh-token",
        },
      });
      assert.equal(res.status, 303, "valid access sign-out must redirect with 303");
      assert.equal(res.headers.get("location"), "/study");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assertClearedSessionCookies(res.headers.getSetCookie(), "valid access sign-out");
      assert.deepEqual(logoutCalls, [
        { scope: "local", authorization: "Bearer active-access-token" },
      ]);
      assert.equal(refreshCalls.length, 0, "valid access sign-out must not call refreshSession");
    }

    // 2. Sign-out with only oucop_refresh (oucop_access evicted): refreshes then revokes, clears cookies
    resetMockState();
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_refresh=stored-refresh-token",
        },
      });
      assert.equal(res.status, 303, "refresh-only sign-out must redirect with 303");
      assert.equal(res.headers.get("location"), "/");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assertClearedSessionCookies(res.headers.getSetCookie(), "refresh-only sign-out");
      assert.deepEqual(refreshCalls, [
        { grantType: "refresh_token", refreshToken: "stored-refresh-token" },
      ]);
      assert.deepEqual(logoutCalls, [
        { scope: "local", authorization: "Bearer refreshed-access-token" },
      ]);
    }

    // 3. Sign-out with expired oucop_access + valid oucop_refresh: falls back to refresh then revokes
    resetMockState();
    failLogoutTokens.add("expired-access-token");
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_access=expired-access-token; oucop_refresh=valid-refresh-token",
        },
      });
      assert.equal(res.status, 303, "expired access + refresh sign-out must redirect with 303");
      assertClearedSessionCookies(res.headers.getSetCookie(), "expired access + refresh sign-out");
      assert.deepEqual(refreshCalls, [
        { grantType: "refresh_token", refreshToken: "valid-refresh-token" },
      ]);
      assert.deepEqual(logoutCalls, [
        { scope: "local", authorization: "Bearer expired-access-token" },
        { scope: "local", authorization: "Bearer refreshed-access-token" },
      ]);
    }

    // 4. Sign-out with revoked/invalid oucop_refresh: refresh fails, no logout call, still clears cookies & 303
    resetMockState();
    refreshReturnErrorStatus = 400;
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_refresh=already-revoked-refresh",
        },
      });
      assert.equal(res.status, 303, "invalid refresh sign-out must redirect with 303");
      assertClearedSessionCookies(res.headers.getSetCookie(), "invalid refresh sign-out");
      assert.equal(refreshCalls.length, 1);
      assert.equal(logoutCalls.length, 0, "failed refresh must not call admin.signOut");
    }

    // 5. Sign-out when Supabase returns 500 errors: still clears cookies and redirects 303
    resetMockState();
    failAllWithStatus = 500;
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_access=some-access; oucop_refresh=some-refresh",
        },
      });
      assert.equal(res.status, 303, "Supabase 500 during sign-out must still redirect with 303");
      assertClearedSessionCookies(res.headers.getSetCookie(), "Supabase 500 sign-out");
    }

    // 6. Sign-out when Supabase drops connections (network error): still clears cookies and redirects 303
    resetMockState();
    dropConnections = true;
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_refresh=unreachable-refresh",
        },
      });
      assert.equal(res.status, 303, "network error during sign-out must still redirect with 303");
      assertClearedSessionCookies(res.headers.getSetCookie(), "network error sign-out");
    }

    // 7. GET /signout is rejected as 405 Allow: POST, clears no cookies, makes no Supabase calls
    resetMockState();
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "GET",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_access=active-access-token; oucop_refresh=active-refresh-token",
        },
      });
      assert.equal(res.status, 405, "GET /signout must return 405");
      assert.equal(res.headers.get("allow"), "POST");
      assert.equal(res.headers.get("set-cookie"), null, "GET /signout must not set cookies");
      assert.equal(res.headers.getSetCookie().length, 0, "GET /signout must not clear cookies");
      assert.equal(logoutCalls.length, 0);
      assert.equal(refreshCalls.length, 0);
    }

    // 8. POST /signout with no session cookies: makes zero Supabase calls, clears cookies, redirects 303
    resetMockState();
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
        },
      });
      assert.equal(res.status, 303, "cookie-less sign-out must redirect with 303");
      assertClearedSessionCookies(res.headers.getSetCookie(), "cookie-less sign-out");
      assert.equal(logoutCalls.length, 0);
      assert.equal(refreshCalls.length, 0);
    }

    // 9. POST /signout missing Origin header -> 403, no cookie clear, no Supabase calls
    resetMockState();
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Cookie: "oucop_refresh=valid-refresh-token",
        },
      });
      assert.equal(res.status, 403, "POST /signout without Origin must return 403");
      assert.equal(res.headers.getSetCookie().length, 0, "403 must not clear cookies");
      assert.equal(logoutCalls.length, 0);
      assert.equal(refreshCalls.length, 0);
    }

    // 10. Existing CSRF protection remains intact (cross-origin POST -> 403)
    resetMockState();
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: "https://evil.example",
          Cookie: "oucop_refresh=valid-refresh-token",
        },
      });
      assert.equal(res.status, 403, "cross-origin POST /signout must return 403");
      assert.equal(res.headers.getSetCookie().length, 0, "403 must not clear cookies");
      assert.equal(logoutCalls.length, 0);
      assert.equal(refreshCalls.length, 0);
    }

    // 11. Non-AuthError throw from admin.signOut still falls back to refreshSession
    resetMockState();
    dropLogoutTokens.add("throwing-access-token");
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          Cookie: "oucop_access=throwing-access-token; oucop_refresh=fallback-refresh-token",
        },
      });
      assert.equal(res.status, 303, "thrown signOut error must still redirect with 303");
      assertClearedSessionCookies(res.headers.getSetCookie(), "thrown signOut sign-out");
      assert.deepEqual(refreshCalls, [
        { grantType: "refresh_token", refreshToken: "fallback-refresh-token" },
      ]);
      assert.deepEqual(logoutCalls, [
        { scope: "local", authorization: "Bearer throwing-access-token" },
        { scope: "local", authorization: "Bearer refreshed-access-token" },
      ]);
    }

    console.log("Worker sign-out revocation tests passed.");
  } finally {
    await mf.dispose();
    await new Promise<void>((resolve) => mockSupabase.close(() => resolve()));
  }
}

await runSignoutTests();
