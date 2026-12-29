import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import {
  buildSignInRedirectPath,
  clearSignInEmailCookie,
  formatSignInEmailCookie,
  getSignInFeedback,
  guestReturnLabel,
  guestReturnPath,
  parseSignInError,
  parseSignInMode,
  parseSignInStatus,
  readSignInEmailCookie,
} from "../lib/signin";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const distServerDir = path.join(rootDir, "dist", "server");

function collectWorkerModules(dir: string) {
  const modules: Array<{
    type: "ESModule" | "CompiledWasm" | "Data";
    path: string;
  }> = [];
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

function runUnitTests() {
  assert.equal(parseSignInMode("signin"), "signin");
  assert.equal(parseSignInMode("create"), "create");
  assert.equal(parseSignInMode("reset"), "reset");
  assert.equal(parseSignInMode("recovery"), "recovery");
  assert.equal(parseSignInMode("unknown"), "signin");

  assert.equal(parseSignInError("invalid_credentials"), "invalid_credentials");
  assert.equal(parseSignInError("raw error string"), null);
  assert.equal(parseSignInStatus("reset_sent"), "reset_sent");
  assert.equal(parseSignInStatus("arbitrary"), null);

  assert.equal(getSignInFeedback(null, null), null);
  assert.equal(getSignInFeedback("invalid_credentials", null)?.tone, "error");
  assert.equal(getSignInFeedback(null, "reset_sent")?.tone, "success");

  assert.equal(
    buildSignInRedirectPath({
      returnTo: "/courses/phar3",
      error: "invalid_credentials",
    }),
    "/signin?return_to=%2Fcourses%2Fphar3&error=invalid_credentials",
  );
  assert.equal(
    buildSignInRedirectPath({
      returnTo: "https://evil.example/phish",
      mode: "reset",
      status: "reset_sent",
    }),
    "/signin?mode=reset&status=reset_sent",
  );

  assert.equal(guestReturnPath("/"), "/");
  assert.equal(guestReturnPath("/notebooks"), "/notebooks");
  assert.equal(
    guestReturnPath("/notebooks?course=pharmacokinetics#top"),
    "/notebooks?course=pharmacokinetics#top",
  );
  assert.equal(
    guestReturnPath("/courses/pharmacokinetics"),
    "/courses/pharmacokinetics",
  );
  assert.equal(
    guestReturnPath("/courses/pharmacokinetics?tab=review#section"),
    "/courses/pharmacokinetics?tab=review#section",
  );
  assert.equal(guestReturnPath("/courses/phar3"), "/courses/phar3");
  assert.equal(guestReturnPath("/courses"), "/");
  assert.equal(guestReturnPath("/courses/"), "/");
  assert.equal(guestReturnPath("/courses//"), "/");
  assert.equal(guestReturnPath("/notebooks-other"), "/");
  assert.equal(guestReturnPath("/chat"), "/");
  assert.equal(guestReturnPath("/chat?thread=t1"), "/");
  assert.equal(guestReturnPath("/chat/source/thread-1/source-1"), "/");
  assert.equal(guestReturnPath("/settings/course-files"), "/");
  assert.equal(
    guestReturnPath("/settings/course-files?course=pharmacokinetics"),
    "/",
  );
  assert.equal(guestReturnPath("/settings/question-reports"), "/");
  assert.equal(guestReturnPath("/courses/../chat"), "/");
  assert.equal(
    guestReturnPath("https://evil.example/courses/pharmacokinetics"),
    "/",
  );
  assert.equal(
    guestReturnPath("//evil.example/courses/pharmacokinetics"),
    "/",
  );

  assert.equal(
    guestReturnLabel("/courses/pharmacokinetics"),
    "Continue as guest · Return to PHAR 7834",
  );
  assert.equal(guestReturnLabel("/courses/phar3"), "Continue as guest");
  assert.equal(guestReturnLabel("/chat"), "Continue as guest");
  assert.equal(guestReturnLabel("https://evil.example"), "Continue as guest");

  const emailCookie = formatSignInEmailCookie("student@ouhsc.edu");
  assert.ok(emailCookie);
  assert.match(emailCookie, /HttpOnly/);
  assert.match(emailCookie, /Secure/);
  assert.match(emailCookie, /SameSite=Lax/);
  assert.match(emailCookie, /Path=\/signin/);
  assert.equal(readSignInEmailCookie(emailCookie), "student@ouhsc.edu");
  assert.match(clearSignInEmailCookie(), /Max-Age=0/);

  console.log("Sign-in unit tests passed.");
}

async function runWorkerTests() {
  assert.ok(
    existsSync(path.join(distServerDir, "index.js")),
    `Built worker not found at ${distServerDir}. Run "npm run build" first.`,
  );

  const userId = "11111111-1111-4111-8111-111111111111";
  const recoverCalls: Array<{ email?: string; redirectTo: string | null }> = [];
  const verifyCalls: Array<{ token_hash?: string; type?: string }> = [];
  const updateUserCalls: Array<{
    authorization: string | undefined;
    password?: string;
  }> = [];
  let tokenFailStatus: number | null = null;
  let recoverFailStatus: number | null = null;

  const mockSupabase = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (reqUrl.pathname === "/auth/v1/token" && req.method === "POST") {
      if (tokenFailStatus !== null) {
        res.writeHead(tokenFailStatus, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "Invalid login credentials (raw upstream text)",
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "mock-access-token",
          refresh_token: "mock-refresh-token",
          expires_in: 3600,
          token_type: "bearer",
          user: { id: userId, email: "student@ouhsc.edu" },
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/auth/v1/recover" && req.method === "POST") {
      const parsed = JSON.parse(rawBody || "{}") as { email?: string };
      recoverCalls.push({
        email: parsed.email,
        redirectTo: reqUrl.searchParams.get("redirect_to"),
      });
      if (recoverFailStatus !== null) {
        res.writeHead(recoverFailStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ msg: "User not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({}));
      return;
    }

    if (reqUrl.pathname === "/auth/v1/verify" && req.method === "POST") {
      const parsed = JSON.parse(rawBody || "{}") as {
        token_hash?: string;
        type?: string;
      };
      verifyCalls.push({ token_hash: parsed.token_hash, type: parsed.type });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "recovery-verified-access-token",
          refresh_token: "recovery-verified-refresh-token",
          expires_in: 3600,
          token_type: "bearer",
          user: { id: userId, email: "student@ouhsc.edu" },
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/auth/v1/user" && req.method === "PUT") {
      const parsed = JSON.parse(rawBody || "{}") as { password?: string };
      updateUserCalls.push({
        authorization: req.headers.authorization,
        password: parsed.password,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: userId,
          email: "student@ouhsc.edu",
        }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: `unexpected mock path: ${req.method} ${reqUrl.pathname}`,
      }),
    );
  });

  await new Promise<void>((resolve) =>
    mockSupabase.listen(0, "127.0.0.1", resolve),
  );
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
      },
    }),
  );

  try {
    const workerUrl = await mf.ready;
    const workerOrigin = workerUrl.origin;

    // 1. GET /signin?return_to=/courses/phar3 renders App Router Clarity Desk page with no-store
    {
      const res = await mf.dispatchFetch(
        `${workerOrigin}/signin?return_to=%2Fcourses%2Fphar3`,
        { method: "GET", redirect: "manual" },
      );
      assert.equal(res.status, 200, "GET /signin must return 200");
      assert.equal(
        res.headers.get("cache-control"),
        "no-store",
        "GET /signin must enforce Cache-Control: no-store",
      );
      const html = await res.text();
      assert.ok(
        html.includes("p2-finals-appearance"),
        "GET /signin must include themeBootstrap for p2-finals-appearance",
      );
      assert.ok(
        html.includes('name="color-scheme"'),
        "GET /signin must include color-scheme metadata",
      );
      assert.ok(
        html.includes('href="/courses/phar3"'),
        "GET /signin must bind Continue as guest to validated return_to",
      );
      assert.ok(
        html.includes("Forgot password?"),
        "GET /signin must render Forgot password? link",
      );
      assert.equal(
        /#782c37/i.test(html),
        false,
        "GET /signin must not contain legacy #782c37 burgundy color",
      );
      assert.equal(
        html.includes('role="alert"'),
        false,
        "GET /signin without error/status must not render empty role=\"alert\"",
      );
      assert.ok(
        html.includes('role="group"') &&
          html.includes('aria-label="Authentication mode"') &&
          html.includes('aria-pressed="true"') &&
          html.includes('aria-pressed="false"'),
        "GET /signin must render mode switcher with role=\"group\" and aria-pressed toggle buttons",
      );
      assert.equal(
        /role="tablist"|role="tab"|aria-selected="/.test(html),
        false,
        "GET /signin must not emit incomplete tablist/tab ARIA roles",
      );
      assert.match(
        html,
        /<h1\b[^>]*tabindex="-1"[^>]*>/i,
        "GET /signin heading must include tabindex=\"-1\" for focus transfer",
      );
    }

    // 2. GET /signin with unsafe return_to falls back to /
    {
      const res = await mf.dispatchFetch(
        `${workerOrigin}/signin?return_to=https%3A%2F%2Fevil.example%2Fphish`,
        { method: "GET", redirect: "manual" },
      );
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.equal(
        /href="[^"]*evil\.example/i.test(html),
        false,
        "unsafe return_to must never appear in rendered href attributes",
      );
      assert.match(
        html,
        /<a href="\/"[^>]*>Continue as guest<\/a>/,
        "unsafe return_to must fall back to href=\"/\" for Continue as guest",
      );
    }

    // 2b. GET /signin with protected return_to routes falls back guest link to / while preserving form return_to
    for (const protectedPath of [
      "/chat",
      "/chat?thread=t1",
      "/settings/course-files",
      "/settings/question-reports",
    ]) {
      const encoded = encodeURIComponent(protectedPath);
      const res = await mf.dispatchFetch(
        `${workerOrigin}/signin?return_to=${encoded}`,
        { method: "GET", redirect: "manual" },
      );
      assert.equal(res.status, 200, `GET /signin for ${protectedPath} must return 200`);
      const html = await res.text();
      const guestLinks = Array.from(
        html.matchAll(/<a href="([^"]+)"[^>]*>Continue as guest[^<]*<\/a>/g),
        (match) => match[1],
      );
      assert.deepEqual(
        guestLinks,
        ["/"],
        `GET /signin for ${protectedPath} must route the guest link to "/"`,
      );
      assert.ok(
        html.includes(`action="/signin?return_to=${encoded}"`),
        `GET /signin for ${protectedPath} must preserve form action return_to`,
      );
      assert.ok(
        html.includes(`name="return_to" value="${protectedPath}"`),
        `GET /signin for ${protectedPath} must preserve hidden return_to input`,
      );
    }

    // 2c. GET /signin with guest-accessible /notebooks preserves /notebooks on the guest link
    {
      const res = await mf.dispatchFetch(
        `${workerOrigin}/signin?return_to=%2Fnotebooks`,
        { method: "GET", redirect: "manual" },
      );
      assert.equal(res.status, 200);
      const html = await res.text();
      const guestLinks = Array.from(
        html.matchAll(/<a href="([^"]+)"[^>]*>Continue as guest[^<]*<\/a>/g),
        (match) => match[1],
      );
      assert.deepEqual(
        guestLinks,
        ["/notebooks"],
        'GET /signin for /notebooks must keep href="/notebooks" on the guest link',
      );
    }

    // 3. Failed POST /signin preserves email via HttpOnly cookie and uses fixed error code
    tokenFailStatus = 400;
    {
      const res = await mf.dispatchFetch(
        `${workerOrigin}/signin?return_to=%2Fcourses%2Fphar3`,
        {
          method: "POST",
          redirect: "manual",
          headers: {
            Origin: workerOrigin,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "email=student%40ouhsc.edu&password=WrongPassword123&action=login",
        },
      );
      assert.equal(res.status, 303, "failed POST /signin must redirect with 303");
      assert.equal(res.headers.get("cache-control"), "no-store");
      const location = res.headers.get("location") ?? "";
      assert.equal(
        location,
        "/signin?return_to=%2Fcourses%2Fphar3&error=invalid_credentials",
      );
      assert.equal(
        location.includes("WrongPassword123"),
        false,
        "password must never appear in redirect Location",
      );
      assert.equal(
        location.includes("raw upstream text"),
        false,
        "raw upstream error must never appear in redirect Location",
      );
      const setCookies = res.headers.getSetCookie();
      const emailCookie = setCookies.find((c) =>
        c.startsWith("oucop_signin_email="),
      );
      assert.ok(emailCookie, "failed POST /signin must set oucop_signin_email cookie");

      // Follow redirect with the email cookie and verify SSR retains email, clears cookie, shows alert
      const getRes = await mf.dispatchFetch(`${workerOrigin}${location}`, {
        method: "GET",
        redirect: "manual",
        headers: { Cookie: emailCookie.split(";")[0] },
      });
      assert.equal(getRes.status, 200);
      const clearedCookie = getRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("oucop_signin_email=;"));
      assert.ok(
        clearedCookie && clearedCookie.includes("Max-Age=0"),
        "GET /signin must clear one-time oucop_signin_email cookie",
      );
      const html = await getRes.text();
      assert.ok(
        html.includes('value="student@ouhsc.edu"'),
        "GET /signin must preserve submitted email in email input",
      );
      assert.ok(
        html.includes('role="alert"'),
        "GET /signin with error must render semantic role=\"alert\"",
      );
      assert.ok(
        html.includes("Check your email and password, then try again."),
        "GET /signin must render mapped error copy",
      );
    }
    tokenFailStatus = null;

    // 4. Password reset request returns neutral confirmation for both existing and non-existent emails
    for (const statusOverride of [null, 400]) {
      recoverFailStatus = statusOverride;
      const res = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "email=student%40ouhsc.edu&action=reset",
      });
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        "/signin?mode=reset&status=reset_sent",
        "password reset must return neutral status=reset_sent regardless of account existence",
      );
    }
    recoverFailStatus = null;
    assert.equal(recoverCalls.length, 2);
    assert.equal(recoverCalls[0].email, "student@ouhsc.edu");
    assert.equal(
      recoverCalls[0].redirectTo,
      `${workerOrigin}/signin?mode=recovery`,
      "resetPasswordForEmail must pass validated same-origin redirectTo",
    );

    // 5. Recovery completion via token_hash verifies OTP and updates password
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=update_password&token_hash=test-token-hash&password=NewSecurePassword1&confirm_password=NewSecurePassword1",
      });
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        "/signin?status=password_updated",
      );
      assert.deepEqual(verifyCalls, [
        { token_hash: "test-token-hash", type: "recovery" },
      ]);
      assert.deepEqual(updateUserCalls[0], {
        authorization: "Bearer recovery-verified-access-token",
        password: "NewSecurePassword1",
      });
    }

    // 6. Recovery completion via implicit recovery_access_token updates password directly
    {
      const res = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=update_password&recovery_access_token=implicit-token-xyz&password=NewSecurePassword2&confirm_password=NewSecurePassword2",
      });
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        "/signin?status=password_updated",
      );
      assert.deepEqual(updateUserCalls[1], {
        authorization: "Bearer implicit-token-xyz",
        password: "NewSecurePassword2",
      });
    }

    // 7. Mismatched recovery passwords fail closed without calling Supabase
    {
      const beforeCount = updateUserCalls.length;
      const res = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=update_password&recovery_access_token=implicit-token-xyz&password=PasswordOne1&confirm_password=PasswordTwo2",
      });
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        "/signin?mode=recovery&error=password_mismatch",
      );
      assert.equal(updateUserCalls.length, beforeCount);
    }

    console.log("Worker sign-in and password reset tests passed.");
  } finally {
    await mf.dispose();
    await new Promise<void>((resolve) => mockSupabase.close(() => resolve()));
  }
}

runUnitTests();
await runWorkerTests();
