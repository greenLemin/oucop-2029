import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import {
  buildSignInRedirectPath,
  clearRecoveryCookie,
  clearSignInEmailCookie,
  formatRecoveryCookie,
  formatSignInEmailCookie,
  getSignInFeedback,
  guestReturnLabel,
  guestReturnPath,
  parseSignInError,
  parseSignInMode,
  parseSignInStatus,
  readRecoveryCookie,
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

  const recoveryCookie = formatRecoveryCookie("recovery.jwt.token-123");
  assert.ok(recoveryCookie);
  assert.match(recoveryCookie, /^oucop_recovery=/);
  assert.match(recoveryCookie, /Path=\/signin/);
  assert.match(recoveryCookie, /HttpOnly/);
  assert.match(recoveryCookie, /Secure/);
  assert.match(recoveryCookie, /SameSite=Lax/);
  assert.match(recoveryCookie, /Max-Age=600/);
  assert.equal(readRecoveryCookie(recoveryCookie), "recovery.jwt.token-123");
  assert.equal(formatRecoveryCookie("   "), null);
  assert.equal(formatRecoveryCookie("x".repeat(4097)), null);
  const clearedRecovery = clearRecoveryCookie();
  assert.match(clearedRecovery, /^oucop_recovery=;/);
  assert.match(clearedRecovery, /Path=\/signin/);
  assert.match(clearedRecovery, /HttpOnly/);
  assert.match(clearedRecovery, /Secure/);
  assert.match(clearedRecovery, /SameSite=Lax/);
  assert.match(clearedRecovery, /Max-Age=0/);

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
  let updateUserFailStatus: number | null = null;
  let dropUpdateUserConnection = false;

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
      if (dropUpdateUserConnection) {
        req.socket.destroy();
        return;
      }
      if (updateUserFailStatus !== null) {
        res.writeHead(updateUserFailStatus, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: updateUserFailStatus,
            msg: "Password update rejected",
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: userId,
          email: "student@ouhsc.edu",
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/auth/v1/logout" && req.method === "POST") {
      res.writeHead(204);
      res.end();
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

    // 5. Recovery completion via token_hash verifies OTP, updates password, and clears oucop_recovery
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
      const clearedRecovery = res.headers
        .getSetCookie()
        .find((c) => c.startsWith("oucop_recovery=;"));
      assert.ok(
        clearedRecovery &&
          clearedRecovery.includes("Path=/signin") &&
          clearedRecovery.includes("Max-Age=0"),
        "successful password update must clear oucop_recovery",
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

    // 7. Mismatched or short recovery passwords fail closed without calling Supabase and preserve recovery_access_token
    {
      const beforeCount = updateUserCalls.length;
      const shortRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=update_password&recovery_access_token=implicit-token-xyz&password=short&confirm_password=short",
      });
      assert.equal(shortRes.status, 303);
      assert.equal(
        shortRes.headers.get("location"),
        "/signin?mode=recovery&error=password_too_short",
      );
      const shortCookie = shortRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("oucop_recovery=implicit-token-xyz;"));
      assert.ok(
        shortCookie &&
          shortCookie.includes("Path=/signin") &&
          shortCookie.includes("HttpOnly") &&
          shortCookie.includes("Max-Age=600"),
        "password_too_short redirect must persist submitted recovery_access_token in oucop_recovery",
      );
      assert.equal(updateUserCalls.length, beforeCount);

      const mismatchRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=update_password&recovery_access_token=implicit-token-xyz&password=PasswordOne1&confirm_password=PasswordTwo2",
      });
      assert.equal(mismatchRes.status, 303);
      assert.equal(
        mismatchRes.headers.get("location"),
        "/signin?mode=recovery&error=password_mismatch",
      );
      const mismatchCookie = mismatchRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("oucop_recovery=implicit-token-xyz;"));
      assert.ok(
        mismatchCookie,
        "password_mismatch redirect must persist submitted recovery_access_token in oucop_recovery",
      );
      assert.equal(updateUserCalls.length, beforeCount);

      // Follow-up retry using only the persisted oucop_recovery cookie succeeds
      const retryRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: mismatchCookie.split(";")[0],
        },
        body: "action=update_password&password=ValidRetryPassword1&confirm_password=ValidRetryPassword1",
      });
      assert.equal(retryRes.status, 303);
      assert.equal(
        retryRes.headers.get("location"),
        "/signin?status=password_updated",
      );
      assert.equal(updateUserCalls.length, beforeCount + 1);
      assert.deepEqual(updateUserCalls[updateUserCalls.length - 1], {
        authorization: "Bearer implicit-token-xyz",
        password: "ValidRetryPassword1",
      });
    }

    // 8. action=reset preserves return_to in redirectTo
    {
      const beforeRecoverCount = recoverCalls.length;
      const res = await mf.dispatchFetch(
        `${workerOrigin}/signin?return_to=%2Fcourses%2Fphar3`,
        {
          method: "POST",
          redirect: "manual",
          headers: {
            Origin: workerOrigin,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "email=student%40ouhsc.edu&action=reset",
        },
      );
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        "/signin?return_to=%2Fcourses%2Fphar3&mode=reset&status=reset_sent",
      );
      assert.equal(recoverCalls.length, beforeRecoverCount + 1);
      assert.equal(
        recoverCalls[recoverCalls.length - 1].redirectTo,
        `${workerOrigin}/signin?return_to=%2Fcourses%2Fphar3&mode=recovery`,
        "resetPasswordForEmail must preserve return_to in redirectTo",
      );
    }

    // 9. token_hash recovery survives 422, 429, 503, and network errors via oucop_recovery cookie
    {
      const verifyCountBefore = verifyCalls.length;
      let activeRecoveryCookie = "";

      const retryCases: Array<{
        status: number | "drop";
        expectedError: string;
      }> = [
        { status: 422, expectedError: "update_failed" },
        { status: 429, expectedError: "rate_limited" },
        { status: 503, expectedError: "unavailable" },
        { status: "drop", expectedError: "unavailable" },
      ];

      for (const [index, retryCase] of retryCases.entries()) {
        updateUserFailStatus =
          typeof retryCase.status === "number" ? retryCase.status : null;
        dropUpdateUserConnection = retryCase.status === "drop";

        const headers: Record<string, string> = {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        };
        if (activeRecoveryCookie) {
          headers.Cookie = activeRecoveryCookie;
        }
        const body =
          index === 0
            ? "action=update_password&token_hash=retry-token-hash&password=RetryPassword1&confirm_password=RetryPassword1"
            : "action=update_password&password=RetryPassword2&confirm_password=RetryPassword2";

        const res = await mf.dispatchFetch(`${workerOrigin}/signin`, {
          method: "POST",
          redirect: "manual",
          headers,
          body,
        });
        assert.equal(res.status, 303);
        const location = res.headers.get("location") ?? "";
        assert.equal(
          location,
          `/signin?mode=recovery&error=${retryCase.expectedError}`,
        );
        const setCookie = res.headers
          .getSetCookie()
          .find((c) =>
            c.startsWith("oucop_recovery=recovery-verified-access-token;"),
          );
        assert.ok(
          setCookie &&
            setCookie.includes("Path=/signin") &&
            setCookie.includes("HttpOnly") &&
            setCookie.includes("Secure") &&
            setCookie.includes("SameSite=Lax") &&
            setCookie.includes("Max-Age=600"),
          `retryable ${retryCase.status} failure must persist oucop_recovery cookie`,
        );
        activeRecoveryCookie = setCookie.split(";")[0];

        // Following GET /signin?mode=recovery&error=... must NOT clear oucop_recovery
        const getRes = await mf.dispatchFetch(`${workerOrigin}${location}`, {
          method: "GET",
          redirect: "manual",
          headers: { Cookie: activeRecoveryCookie },
        });
        assert.equal(getRes.status, 200);
        assert.equal(
          getRes.headers
            .getSetCookie()
            .some((c) => c.startsWith("oucop_recovery=")),
          false,
          "GET /signin must not clear oucop_recovery",
        );
      }

      updateUserFailStatus = null;
      dropUpdateUserConnection = false;

      // Final retry succeeds using only the persisted cookie and clears oucop_recovery
      const successRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: activeRecoveryCookie,
        },
        body: "action=update_password&password=FinalValidPassword1&confirm_password=FinalValidPassword1",
      });
      assert.equal(successRes.status, 303);
      assert.equal(
        successRes.headers.get("location"),
        "/signin?status=password_updated",
      );
      const clearedCookie = successRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("oucop_recovery=;"));
      assert.ok(
        clearedCookie &&
          clearedCookie.includes("Path=/signin") &&
          clearedCookie.includes("Max-Age=0"),
        "final retry success must clear oucop_recovery",
      );
      assert.equal(
        verifyCalls.length,
        verifyCountBefore + 1,
        "token_hash must only be verified once across retries",
      );
      assert.deepEqual(updateUserCalls[updateUserCalls.length - 1], {
        authorization: "Bearer recovery-verified-access-token",
        password: "FinalValidPassword1",
      });
    }

    // 10. action=stash_recovery persists hash recovery token across GET /signin?mode=recovery reload
    {
      const crossOriginRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=stash_recovery&recovery_access_token=hash-stashed-token",
      });
      assert.equal(crossOriginRes.status, 403);
      assert.equal(crossOriginRes.headers.getSetCookie().length, 0);

      const emptyRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=stash_recovery&recovery_access_token=",
      });
      assert.equal(emptyRes.status, 400);
      assert.equal(emptyRes.headers.getSetCookie().length, 0);

      const stashRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=stash_recovery&recovery_access_token=hash-stashed-token",
      });
      assert.equal(stashRes.status, 204);
      assert.equal(stashRes.headers.get("cache-control"), "no-store");
      const stashedCookie = stashRes.headers
        .getSetCookie()
        .find((c) => c.startsWith("oucop_recovery=hash-stashed-token;"));
      assert.ok(
        stashedCookie &&
          stashedCookie.includes("Path=/signin") &&
          stashedCookie.includes("HttpOnly") &&
          stashedCookie.includes("Secure") &&
          stashedCookie.includes("SameSite=Lax") &&
          stashedCookie.includes("Max-Age=600"),
        "action=stash_recovery must set HttpOnly oucop_recovery cookie",
      );

      // Simulated page reload on /signin?mode=recovery preserves the cookie
      const reloadRes = await mf.dispatchFetch(
        `${workerOrigin}/signin?mode=recovery`,
        {
          method: "GET",
          redirect: "manual",
          headers: { Cookie: stashedCookie.split(";")[0] },
        },
      );
      assert.equal(reloadRes.status, 200);
      assert.equal(
        reloadRes.headers
          .getSetCookie()
          .some((c) => c.startsWith("oucop_recovery=")),
        false,
        "reload of GET /signin?mode=recovery must preserve oucop_recovery",
      );

      // Submit new password after reload with no hidden token inputs
      const updateRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: stashedCookie.split(";")[0],
        },
        body: "action=update_password&password=ReloadedPassword1&confirm_password=ReloadedPassword1",
      });
      assert.equal(updateRes.status, 303);
      assert.equal(
        updateRes.headers.get("location"),
        "/signin?status=password_updated",
      );
      assert.deepEqual(updateUserCalls[updateUserCalls.length - 1], {
        authorization: "Bearer hash-stashed-token",
        password: "ReloadedPassword1",
      });
    }

    // 11. 401, 403, missing token, POST /signout, and successful login all clear oucop_recovery
    for (const status of [401, 403]) {
      updateUserFailStatus = status;
      const res = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: "oucop_recovery=expired-recovery-token",
        },
        body: "action=update_password&password=NewPassword123&confirm_password=NewPassword123",
      });
      assert.equal(res.status, 303);
      assert.equal(
        res.headers.get("location"),
        "/signin?mode=reset&error=invalid_recovery",
      );
      const cleared = res.headers
        .getSetCookie()
        .find((c) => c.startsWith("oucop_recovery=;"));
      assert.ok(
        cleared &&
          cleared.includes("Path=/signin") &&
          cleared.includes("Max-Age=0"),
        `HTTP ${status} from PUT /auth/v1/user must clear oucop_recovery`,
      );
    }
    updateUserFailStatus = null;

    {
      const missingRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "action=update_password&password=NewPassword123&confirm_password=NewPassword123",
      });
      assert.equal(missingRes.status, 303);
      assert.equal(
        missingRes.headers.get("location"),
        "/signin?mode=reset&error=invalid_recovery",
      );
      assert.ok(
        missingRes.headers
          .getSetCookie()
          .some(
            (c) =>
              c.startsWith("oucop_recovery=;") &&
              c.includes("Path=/signin") &&
              c.includes("Max-Age=0"),
          ),
        "missing recovery token must clear oucop_recovery",
      );

      // Signed-in oucop_access fallback must NOT copy oucop_access into oucop_recovery on failure
      updateUserFailStatus = 422;
      const accessFallbackRes = await mf.dispatchFetch(
        `${workerOrigin}/signin`,
        {
          method: "POST",
          redirect: "manual",
          headers: {
            Origin: workerOrigin,
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: "oucop_access=signed-in-session-token",
          },
          body: "action=update_password&password=WeakPassword1&confirm_password=WeakPassword1",
        },
      );
      updateUserFailStatus = null;
      assert.equal(accessFallbackRes.status, 303);
      assert.equal(
        accessFallbackRes.headers.get("location"),
        "/signin?mode=recovery&error=update_failed",
      );
      assert.equal(
        accessFallbackRes.headers
          .getSetCookie()
          .some((c) => c.startsWith("oucop_recovery=")),
        false,
        "oucop_access session token must never be persisted into oucop_recovery",
      );

      // POST /signout clears oucop_recovery with Path=/signin and Max-Age=0
      const signoutRes = await mf.dispatchFetch(`${workerOrigin}/signout`, {
        method: "POST",
        redirect: "manual",
        headers: { Origin: workerOrigin },
      });
      assert.equal(signoutRes.status, 303);
      assert.ok(
        signoutRes.headers
          .getSetCookie()
          .some(
            (c) =>
              c.startsWith("oucop_recovery=;") &&
              c.includes("Path=/signin") &&
              c.includes("Max-Age=0"),
          ),
        "POST /signout must clear oucop_recovery",
      );

      // Successful login clears oucop_recovery
      const loginRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "email=student%40ouhsc.edu&password=ValidPassword123&action=login",
      });
      assert.equal(loginRes.status, 303);
      assert.equal(loginRes.headers.get("location"), "/");
      assert.ok(
        loginRes.headers
          .getSetCookie()
          .some(
            (c) =>
              c.startsWith("oucop_recovery=;") &&
              c.includes("Path=/signin") &&
              c.includes("Max-Age=0"),
          ),
        "successful login must clear oucop_recovery",
      );
    }

    console.log("Worker sign-in and password reset tests passed.");
  } finally {
    await mf.dispose();
    await new Promise<void>((resolve) => mockSupabase.close(() => resolve()));
  }
}

runUnitTests();
await runWorkerTests();
