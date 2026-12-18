import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";

const server = resolve("dist/server");
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);

const SUPABASE_URL = "https://supabase.test";
const OWNER_TOKEN = "owner-fixture-token";
const LEARNER_TOKEN = "learner-fixture-token";
const EXPECTED_CSRF_ERROR = "Open this action from P2 Finals Launcher.";

let rpcCalls = 0;

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: resolve(server, file),
  })),
  modulesRoot: server,
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["COURSE_PDFS"],
  bindings: {
    SUPABASE_URL,
    SUPABASE_SECRET_KEY: "test-secret-key",
    SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
    FINALS_PRIVATE_CHAT: "true",
    FINALS_MAINTENANCE: "true",
  },
  async outboundService(request) {
    const url = new URL(request.url);
    if (url.origin === SUPABASE_URL && url.pathname === "/auth/v1/user") {
      const auth = request.headers.get("authorization") ?? "";
      if (auth === `Bearer ${OWNER_TOKEN}`) {
        return Response.json({
          id: "owner-user-id",
          email: "owner@ou.edu",
          email_confirmed_at: "2026-01-01T00:00:00.000Z",
          app_metadata: { oucop_admin: true },
        });
      }
      if (auth === `Bearer ${LEARNER_TOKEN}`) {
        return Response.json({
          id: "learner-user-id",
          email: "learner@ou.edu",
          email_confirmed_at: "2026-01-01T00:00:00.000Z",
          app_metadata: { oucop_admin: false },
        });
      }
      return Response.json({ message: "Invalid JWT" }, { status: 401 });
    }
    if (url.origin === SUPABASE_URL && url.pathname === "/rest/v1/rpc/study_batch") {
      rpcCalls++;
      const payload = await request.json();
      const count = Array.isArray(payload.statements) ? payload.statements.length : 1;
      return Response.json(
        Array.from({ length: count }, () => ({
          results: [],
          meta: { changes: 0 },
          success: true,
        })),
      );
    }
    throw new Error(`Unexpected outbound request: ${request.method} ${request.url}`);
  },
});

const ownerHeaders = {
  Cookie: `oucop_access=${OWNER_TOKEN}`,
  "Content-Type": "application/x-www-form-urlencoded",
};

const learnerHeaders = {
  Cookie: `oucop_access=${LEARNER_TOKEN}`,
  "Content-Type": "application/json",
};

const targetUrl = "http://localhost/api/finals-admin?action=regrade-php-q11";

try {
  // 1. Control: same-origin POST with matching Origin and Sec-Fetch-Site: same-origin must succeed with 200
  const control = await worker.dispatchFetch(targetUrl, {
    method: "POST",
    headers: {
      ...ownerHeaders,
      Origin: "http://localhost",
      "Sec-Fetch-Site": "same-origin",
    },
    body: "",
  });
  const controlBody = await control.json();
  assert.equal(control.status, 200, `Control expected 200, got ${control.status}: ${JSON.stringify(controlBody)}`);
  assert.equal(controlBody.scanned, 0);
  assert.equal(controlBody.updated, 0);

  const rpcCallsAfterControl = rpcCalls;

  // 2. Sec-Fetch-Site: cross-site must return 403 before hitting DB
  const crossSite = await worker.dispatchFetch(targetUrl, {
    method: "POST",
    headers: {
      ...ownerHeaders,
      Origin: "http://localhost",
      "Sec-Fetch-Site": "cross-site",
    },
    body: "",
  });
  const crossSiteBody = await crossSite.json();
  assert.equal(crossSite.status, 403, JSON.stringify(crossSiteBody));
  assert.equal(crossSiteBody.error, EXPECTED_CSRF_ERROR);

  // 3. Sibling Origin with Sec-Fetch-Site: same-site must return 403
  const siblingSameSite = await worker.dispatchFetch(targetUrl, {
    method: "POST",
    headers: {
      ...ownerHeaders,
      Origin: "https://sibling.localhost",
      "Sec-Fetch-Site": "same-site",
    },
    body: "",
  });
  const siblingBody = await siblingSameSite.json();
  assert.equal(siblingSameSite.status, 403, JSON.stringify(siblingBody));
  assert.equal(siblingBody.error, EXPECTED_CSRF_ERROR);

  // 4. Sec-Fetch-Site: same-site without Origin must return 403
  const sameSiteNoOrigin = await worker.dispatchFetch(targetUrl, {
    method: "POST",
    headers: {
      ...ownerHeaders,
      "Sec-Fetch-Site": "same-site",
    },
    body: "",
  });
  const sameSiteNoOriginBody = await sameSiteNoOrigin.json();
  assert.equal(sameSiteNoOrigin.status, 403, JSON.stringify(sameSiteNoOriginBody));
  assert.equal(sameSiteNoOriginBody.error, EXPECTED_CSRF_ERROR);

  // 5. Mismatched Origin without Sec-Fetch-Site must return 403
  const mismatchedOrigin = await worker.dispatchFetch(targetUrl, {
    method: "POST",
    headers: {
      ...ownerHeaders,
      Origin: "https://untrusted.example",
    },
    body: "",
  });
  const mismatchedBody = await mismatchedOrigin.json();
  assert.equal(mismatchedOrigin.status, 403, JSON.stringify(mismatchedBody));
  assert.equal(mismatchedBody.error, EXPECTED_CSRF_ERROR);

  // 6. Browser/form POST omitting both Origin and Sec-Fetch-Site on /api/finals-admin must return 403
  const missingHeadersForm = await worker.dispatchFetch(targetUrl, {
    method: "POST",
    headers: {
      ...ownerHeaders,
    },
    body: "",
  });
  const missingHeadersFormBody = await missingHeadersForm.json();
  assert.equal(missingHeadersForm.status, 403, JSON.stringify(missingHeadersFormBody));
  assert.equal(missingHeadersFormBody.error, EXPECTED_CSRF_ERROR);

  // 7. Browser POST (User-Agent) omitting both Origin and Sec-Fetch-Site must return 403
  const missingHeadersBrowser = await worker.dispatchFetch(targetUrl, {
    method: "POST",
    headers: {
      Cookie: `oucop_access=${OWNER_TOKEN}`,
      "User-Agent": "Mozilla/5.0",
    },
    body: "",
  });
  const missingHeadersBrowserBody = await missingHeadersBrowser.json();
  assert.equal(missingHeadersBrowser.status, 403, JSON.stringify(missingHeadersBrowserBody));
  assert.equal(missingHeadersBrowserBody.error, EXPECTED_CSRF_ERROR);

  // 8. Authenticated non-admin POST via requireApiUser rejects sibling Origin / same-site / untrusted Origin
  const studyUrl = "http://localhost/api/finals/pharmacokinetics/study";
  const studyPayload = JSON.stringify({
    account: "learner-user-id",
    items: [
      {
        id: "card-1",
        kind: "card",
        title: "Half-life",
        body: "t1/2 = 0.693 / k",
        updatedAt: Date.now(),
      },
    ],
  });

  const studySibling = await worker.dispatchFetch(studyUrl, {
    method: "POST",
    headers: {
      ...learnerHeaders,
      Origin: "https://sibling.localhost",
      "Sec-Fetch-Site": "same-site",
    },
    body: studyPayload,
  });
  assert.equal(studySibling.status, 403);
  assert.equal((await studySibling.json()).error, EXPECTED_CSRF_ERROR);

  const studyUntrusted = await worker.dispatchFetch(studyUrl, {
    method: "POST",
    headers: {
      ...learnerHeaders,
      Origin: "https://untrusted.example",
    },
    body: studyPayload,
  });
  assert.equal(studyUntrusted.status, 403);
  assert.equal((await studyUntrusted.json()).error, EXPECTED_CSRF_ERROR);

  // None of the rejected CSRF requests should have reached the database RPC
  assert.equal(rpcCalls, rpcCallsAfterControl, "Rejected CSRF requests must not trigger DB updates");

  // 9. Same-origin authenticated POST to requireApiUser succeeds with 200
  const studyOk = await worker.dispatchFetch(studyUrl, {
    method: "POST",
    headers: {
      ...learnerHeaders,
      Origin: "http://localhost",
      "Sec-Fetch-Site": "same-origin",
    },
    body: studyPayload,
  });
  assert.equal(studyOk.status, 200, await studyOk.clone().text());

  // 10. GET endpoints remain unaffected by state-changing origin checks
  const getAdmin = await worker.dispatchFetch(
    "http://localhost/api/finals-admin?view=question-reports",
    {
      method: "GET",
      headers: {
        Cookie: `oucop_access=${OWNER_TOKEN}`,
        "Sec-Fetch-Site": "same-site",
      },
    },
  );
  assert.equal(getAdmin.status, 200, await getAdmin.clone().text());

  // 11. Question report POST action rejects sibling Origin / same-site with 403
  const reportSibling = await worker.dispatchFetch(
    "http://localhost/api/finals-admin?action=question-report-probe",
    {
      method: "POST",
      headers: {
        ...ownerHeaders,
        Origin: "https://sibling.localhost",
        "Sec-Fetch-Site": "same-site",
      },
      body: "",
    },
  );
  assert.equal(reportSibling.status, 403);
  assert.equal((await reportSibling.json()).error, EXPECTED_CSRF_ERROR);

  console.log("SECURE");
} finally {
  await worker.dispose();
}
