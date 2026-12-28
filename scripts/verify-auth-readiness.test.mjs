import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateAuthReadiness,
  fetchAuthConfig,
  formatReadinessSummary,
  parseArgs,
} from "./verify-auth-readiness.mjs";

const scriptPath = fileURLToPath(
  new URL("./verify-auth-readiness.mjs", import.meta.url),
);

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        status,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function buildValidConfig(overrides = {}) {
  return {
    smtp_host: "smtp.resend.com",
    smtp_port: "587",
    smtp_user: "resend-secret-user",
    smtp_pass: "re_live_super_secret_password_12345",
    smtp_admin_email: "noreply@oucop-2029.app",
    rate_limit_email_sent: 60,
    mailer_autoconfirm: false,
    mailer_allow_unverified_email_sign_ins: false,
    ...overrides,
  };
}

test("evaluateAuthReadiness passes for valid custom SMTP config with quota >= 30", () => {
  const result = evaluateAuthReadiness(buildValidConfig({ smtp_port: 587, rate_limit_email_sent: 30 }));
  assert.equal(result.ok, true, `Unexpected errors: ${result.errors.join("; ")}`);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.summary, {
    smtpHost: "smtp.resend.com",
    smtpPort: 587,
    smtpAdminEmailConfigured: true,
    rateLimitEmailSent: 30,
    mailerAutoconfirm: false,
    mailerAllowUnverifiedEmailSignIns: false,
  });
});

test("evaluateAuthReadiness fails when smtp_host is null or empty", () => {
  for (const smtp_host of [null, undefined, "", "   "]) {
    const result = evaluateAuthReadiness(buildValidConfig({ smtp_host }));
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("smtp_host")));
  }
});

test("evaluateAuthReadiness fails when smtp_port is missing or out of range", () => {
  for (const smtp_port of [null, undefined, "", "0", "70000", "abc", 0, 65536]) {
    const result = evaluateAuthReadiness(buildValidConfig({ smtp_port }));
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("smtp_port")));
  }
});

test("evaluateAuthReadiness fails when smtp_admin_email is null or invalid and never leaks it", () => {
  const badEmail = "not-an-email-secret-value";
  const result = evaluateAuthReadiness(buildValidConfig({ smtp_admin_email: badEmail }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("smtp_admin_email")));
  assert.equal(result.errors.join("\n").includes(badEmail), false);
});

test("evaluateAuthReadiness fails when rate_limit_email_sent is below 30", () => {
  for (const rate_limit_email_sent of [null, undefined, 0, 2, 29]) {
    const result = evaluateAuthReadiness(buildValidConfig({ rate_limit_email_sent }));
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("rate_limit_email_sent")));
  }
});

test("evaluateAuthReadiness fails when mailer_autoconfirm or unverified sign-in policy mismatches", () => {
  const autoConfirmResult = evaluateAuthReadiness(
    buildValidConfig({ mailer_autoconfirm: true }),
  );
  assert.equal(autoConfirmResult.ok, false);
  assert.ok(autoConfirmResult.errors.some((e) => e.includes("mailer_autoconfirm")));

  const unverifiedResult = evaluateAuthReadiness(
    buildValidConfig({ mailer_allow_unverified_email_sign_ins: true }),
  );
  assert.equal(unverifiedResult.ok, false);
  assert.ok(
    unverifiedResult.errors.some((e) =>
      e.includes("mailer_allow_unverified_email_sign_ins"),
    ),
  );
});

test("formatReadinessSummary never outputs email addresses or SMTP credentials", () => {
  const config = buildValidConfig();
  const result = evaluateAuthReadiness(config);
  assert.equal(result.ok, true);
  const line = formatReadinessSummary("yeixenfglbqgzbyxfsoe", result.summary);
  assert.ok(line.includes("smtp_host=smtp.resend.com"));
  assert.ok(line.includes("smtp_admin_email=configured"));
  assert.ok(line.includes("rate_limit_email_sent=60/hour"));
  assert.equal(line.includes(config.smtp_admin_email), false);
  assert.equal(line.includes(config.smtp_user), false);
  assert.equal(line.includes(config.smtp_pass), false);
});

test("parseArgs parses CLI flags and environment defaults", () => {
  const parsed = parseArgs(
    [
      "--project-ref=yeixenfglbqgzbyxfsoe",
      "--min-email-rate-limit=60",
      "--expected-autoconfirm=false",
      "--api-base-url=http://127.0.0.1:9999/",
    ],
    {},
  );
  assert.deepEqual(parsed, {
    projectRef: "yeixenfglbqgzbyxfsoe",
    minEmailRateLimit: 60,
    expectedAutoconfirm: false,
    apiBaseUrl: "http://127.0.0.1:9999",
  });
});

test("CLI queries GET /v1/projects/{ref}/config/auth, passes on valid config, fails on drift, and redacts secrets", async () => {
  let mockStatus = 200;
  let mockPayload = buildValidConfig();
  const requests = [];

  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
    });
    res.writeHead(mockStatus, { "Content-Type": "application/json" });
    res.end(JSON.stringify(mockPayload));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const secretToken = "sbp_secret_management_token_do_not_log";

  try {
    // 1. Valid config exits 0 and never logs token, email, or SMTP credentials
    const passRun = await runCli([`--api-base-url=${baseUrl}`], {
      ...process.env,
      SUPABASE_ACCESS_TOKEN: secretToken,
      SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
    });
    assert.equal(passRun.status, 0, `Expected exit 0, stderr: ${passRun.stderr}`);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "GET");
    assert.equal(requests[0].url, "/v1/projects/yeixenfglbqgzbyxfsoe/config/auth");
    assert.equal(requests[0].authorization, `Bearer ${secretToken}`);
    const combinedPass = `${passRun.stdout}\n${passRun.stderr}`;
    assert.equal(combinedPass.includes(secretToken), false);
    assert.equal(combinedPass.includes(mockPayload.smtp_admin_email), false);
    assert.equal(combinedPass.includes(mockPayload.smtp_user), false);
    assert.equal(combinedPass.includes(mockPayload.smtp_pass), false);

    // 2. Built-in mailer drift (smtp_host: null, rate_limit_email_sent: 2) exits non-zero
    mockPayload = buildValidConfig({
      smtp_host: null,
      smtp_port: null,
      smtp_admin_email: null,
      rate_limit_email_sent: 2,
    });
    const driftRun = await runCli([`--api-base-url=${baseUrl}`], {
      ...process.env,
      SUPABASE_ACCESS_TOKEN: secretToken,
      SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
    });
    assert.notEqual(driftRun.status, 0);
    assert.ok(driftRun.stderr.includes("smtp_host"));
    assert.ok(driftRun.stderr.includes("rate_limit_email_sent"));
    assert.equal(`${driftRun.stdout}\n${driftRun.stderr}`.includes(secretToken), false);

    // 3. HTTP 401 from Supabase Management API exits non-zero without leaking token
    mockStatus = 401;
    mockPayload = { message: "Unauthorized" };
    await assert.rejects(
      fetchAuthConfig({
        projectRef: "yeixenfglbqgzbyxfsoe",
        accessToken: secretToken,
        apiBaseUrl: baseUrl,
      }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes("HTTP 401"));
        assert.equal(err.message.includes(secretToken), false);
        return true;
      },
    );

    // 4. Missing credentials exits non-zero
    const missingTokenRun = await runCli([], {
      PATH: process.env.PATH,
      SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
    });
    assert.notEqual(missingTokenRun.status, 0);
    assert.ok(missingTokenRun.stderr.includes("SUPABASE_ACCESS_TOKEN"));
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
});
