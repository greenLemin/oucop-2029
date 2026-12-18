import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const SUPABASE_URL = "https://supabase.test";
const PUBLISHABLE_KEY = "sb_publishable_test_key";
const SECRET_KEY = "sb_secret_test_key";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);

const outboundLog = [];
let logoutHandler = () => new Response(null, { status: 204 });
let refreshHandler = () =>
  Response.json(
    {
      error: "invalid_grant",
      error_description: "Invalid Refresh Token: Refresh Token Not Found",
    },
    { status: 400 },
  );
let userHandler = (token) => {
  const isAdmin = token === "admin-access-token";
  return Response.json({
    id: isAdmin ? "owner-user-id" : "student-user-id",
    email: isAdmin ? "owner@oucop.test" : "student@oucop.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    app_metadata: { oucop_admin: isAdmin },
  });
};

const chats = new Map();

function handleStudyBatch(statements) {
  return statements.map(({ query, args }) => {
    if (query.startsWith("SELECT * FROM finals_chats")) {
      const row = chats.get(args[0]);
      return { results: row ? [row] : [], meta: { changes: 0 }, success: true };
    }
    if (query.includes("INSERT INTO finals_chats")) {
      const [id, , , title, updatedAt] = args;
      if (!chats.has(id)) {
        chats.set(id, {
          id,
          title,
          updated_at: updatedAt,
          messages: "[]",
          run_id: null,
          run_until: 0,
        });
      }
      return { results: [], meta: { changes: 1 }, success: true };
    }
    if (query.includes("UPDATE finals_chats SET run_id=?,run_until=?") ||
        query.includes("UPDATE finals_chats SET run_id=($1->>0),run_until=")) {
      const [runId, runUntil, chatId] = args;
      const row = chats.get(chatId);
      if (row) {
        row.run_id = runId;
        row.run_until = runUntil;
        return { results: [{ ...row }], meta: { changes: 1 }, success: true };
      }
      return { results: [], meta: { changes: 0 }, success: true };
    }
    if (query.includes("UPDATE finals_chats SET updated_at=")) {
      const [updatedAt, title, messages, chatId] = args;
      const row = chats.get(chatId);
      if (row) {
        row.updated_at = updatedAt;
        row.title = title;
        row.messages = messages;
        row.run_id = null;
        row.run_until = 0;
        return { results: [{ ...row }], meta: { changes: 1 }, success: true };
      }
      return { results: [], meta: { changes: 0 }, success: true };
    }
    return { results: [], meta: { changes: 0 }, success: true };
  });
}

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["COURSE_PDFS"],
  bindings: {
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: SECRET_KEY,
  },
  async outboundService(request) {
    const url = new URL(request.url);
    outboundLog.push({
      method: request.method,
      url: request.url,
      pathname: url.pathname,
      search: url.search,
      apikey: request.headers.get("apikey"),
      authorization: request.headers.get("authorization"),
    });

    if (url.origin === SUPABASE_URL && url.pathname === "/auth/v1/logout") {
      return logoutHandler(request);
    }
    if (url.origin === SUPABASE_URL && url.pathname === "/auth/v1/token") {
      return refreshHandler(request);
    }
    if (url.origin === SUPABASE_URL && url.pathname === "/auth/v1/user") {
      const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";
      return userHandler(token, request);
    }
    if (url.origin === SUPABASE_URL && url.pathname === "/rest/v1/rpc/study_batch") {
      const { statements } = await request.json();
      return Response.json(handleStudyBatch(statements));
    }
    return new Response("Not Found", { status: 404 });
  },
});

function getSetCookies(response) {
  return response.headers.getSetCookie();
}

function assertCookiesCleared(response, context) {
  const cookies = getSetCookies(response);
  assert.ok(
    cookies.some((c) => c.startsWith("oucop_access=;") && c.includes("Max-Age=0")),
    `${context}: expected oucop_access to be cleared, got ${JSON.stringify(cookies)}`,
  );
  assert.ok(
    cookies.some((c) => c.startsWith("oucop_refresh=;") && c.includes("Max-Age=0")),
    `${context}: expected oucop_refresh to be cleared, got ${JSON.stringify(cookies)}`,
  );
}

try {
  // 1. /signout uses SUPABASE_SECRET_KEY and clears cookies
  outboundLog.length = 0;
  logoutHandler = () => new Response(null, { status: 204 });
  {
    const res = await worker.dispatchFetch("http://localhost/signout?return_to=/courses", {
      headers: {
        cookie: "oucop_access=live-access-jwt; oucop_refresh=live-refresh-token",
      },
      redirect: "manual",
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/courses");
    assertCookiesCleared(res, "/signout success");

    const logoutCalls = outboundLog.filter((r) => r.pathname === "/auth/v1/logout");
    assert.equal(logoutCalls.length, 1, "Expected 1 Supabase logout call");
    assert.equal(logoutCalls[0].search, "?scope=local");
    assert.equal(
      logoutCalls[0].apikey,
      SECRET_KEY,
      "Expected /signout to authenticate admin.signOut with SUPABASE_SECRET_KEY",
    );
    assert.equal(logoutCalls[0].authorization, "Bearer live-access-jwt");
  }

  // 2. /signout still clears cookies and redirects when admin.signOut returns an error
  outboundLog.length = 0;
  logoutHandler = () =>
    Response.json({ message: "upstream failure" }, { status: 500 });
  {
    const res = await worker.dispatchFetch("http://localhost/signout", {
      headers: { cookie: "oucop_access=live-access-jwt; oucop_refresh=live-refresh-token" },
      redirect: "manual",
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/");
    assertCookiesCleared(res, "/signout with upstream error");
  }

  // 3. /signout without oucop_access skips admin.signOut, clears both cookies, and redirects
  outboundLog.length = 0;
  {
    const res = await worker.dispatchFetch("http://localhost/signout", {
      headers: { cookie: "oucop_refresh=stale-refresh-only" },
      redirect: "manual",
    });
    assert.equal(res.status, 303);
    assertCookiesCleared(res, "/signout without oucop_access");
    assert.equal(
      outboundLog.filter((r) => r.pathname === "/auth/v1/logout").length,
      0,
      "Expected no Supabase logout call when oucop_access is absent",
    );
  }

  // 4. Failed refreshSession (400 invalid_grant) clears oucop_refresh and oucop_access
  outboundLog.length = 0;
  refreshHandler = () =>
    Response.json(
      {
        error: "invalid_grant",
        error_description: "Invalid Refresh Token: Refresh Token Not Found",
      },
      { status: 400 },
    );
  {
    const res = await worker.dispatchFetch("http://localhost/api/session", {
      headers: { cookie: "oucop_refresh=expired-refresh-token" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { signedIn: false });
    assertCookiesCleared(res, "invalid refresh token");
  }

  // 5. Transient 503 on refreshSession preserves oucop_refresh
  outboundLog.length = 0;
  refreshHandler = () =>
    Response.json({ message: "Service unavailable" }, { status: 503 });
  {
    const res = await worker.dispatchFetch("http://localhost/api/session", {
      headers: { cookie: "oucop_refresh=valid-refresh-during-outage" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { signedIn: false });
    const cookies = getSetCookies(res);
    assert.equal(
      cookies.length,
      0,
      `Expected no Set-Cookie headers on transient 503, got ${JSON.stringify(cookies)}`,
    );
  }

  // 6. Transient 429 on refreshSession preserves oucop_refresh
  outboundLog.length = 0;
  refreshHandler = () =>
    Response.json({ message: "Too many requests" }, { status: 429 });
  {
    const res = await worker.dispatchFetch("http://localhost/api/session", {
      headers: { cookie: "oucop_refresh=valid-refresh-during-429" },
    });
    assert.equal(res.status, 200);
    assert.equal(getSetCookies(res).length, 0, "Expected no Set-Cookie headers on 429");
  }

  // 7. Network error on refreshSession preserves oucop_refresh
  outboundLog.length = 0;
  refreshHandler = () => {
    throw new TypeError("network failure");
  };
  {
    const res = await worker.dispatchFetch("http://localhost/api/session", {
      headers: { cookie: "oucop_refresh=valid-refresh-during-network-error" },
    });
    assert.equal(res.status, 200);
    assert.equal(
      getSetCookies(res).length,
      0,
      "Expected no Set-Cookie headers on network failure",
    );
  }

  // 8. Valid refreshSession sets new session cookies and resolves signed-in account
  outboundLog.length = 0;
  refreshHandler = () =>
    Response.json({
      access_token: "student-access-token",
      refresh_token: "rotated-refresh-token",
      expires_in: 3600,
      token_type: "bearer",
      user: {
        id: "student-user-id",
        email: "student@oucop.test",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: { oucop_admin: false },
      },
    });
  {
    const res = await worker.dispatchFetch("http://localhost/api/session", {
      headers: { cookie: "oucop_refresh=valid-refresh-token" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      signedIn: true,
      userId: "student-user-id",
      email: "student@oucop.test",
    });
    const cookies = getSetCookies(res);
    assert.ok(
      cookies.some((c) => c.startsWith("oucop_access=student-access-token;")),
      "Expected refreshed oucop_access cookie",
    );
    assert.ok(
      cookies.some((c) => c.startsWith("oucop_refresh=rotated-refresh-token;")),
      "Expected rotated oucop_refresh cookie",
    );
  }

  // 9. POST /api/finals/pharmacokinetics (mode: "ask") calls GET /auth/v1/user exactly once
  for (const [label, token] of [
    ["non-admin", "student-access-token"],
    ["admin", "admin-access-token"],
  ]) {
    outboundLog.length = 0;
    const res = await worker.dispatchFetch(
      "http://localhost/api/finals/pharmacokinetics",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: `oucop_access=${token}`,
        },
        body: JSON.stringify({
          action: "send",
          chatId: crypto.randomUUID(),
          turnId: crypto.randomUUID(),
          runId: crypto.randomUUID(),
          mode: "ask",
          text: "What is vancomycin AUC?",
        }),
      },
    );
    const body = await res.text();
    assert.equal(res.status, 200, `${label}: ${body}`);
    const userLookups = outboundLog.filter((r) => r.pathname === "/auth/v1/user");
    assert.equal(
      userLookups.length,
      1,
      `${label}: expected exactly 1 GET /auth/v1/user lookup during tutor turn, got ${userLookups.length}`,
    );
  }

  console.log("All auth worker verification checks passed.");
} finally {
  await worker.dispose();
}
