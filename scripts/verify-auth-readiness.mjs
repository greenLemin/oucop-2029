import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_SUPABASE_API_BASE_URL = "https://api.supabase.com";
export const DEFAULT_MIN_EMAIL_RATE_LIMIT = 30;
export const DEFAULT_EXPECTED_AUTOCONFIRM = false;

const PROJECT_REF_RE = /^[a-z0-9-]+$/i;
const EMAIL_SHAPE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parsePositiveInt(raw, label) {
  if (!/^[1-9]\d*$/.test(String(raw))) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return Number.parseInt(String(raw), 10);
}

function parseBooleanFlag(raw, label) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${label} must be "true" or "false".`);
}

function parseSmtpPort(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return parsed >= 1 && parsed <= 65535 ? parsed : null;
  }
  return null;
}

export function printUsage() {
  console.log(`Usage: node scripts/verify-auth-readiness.mjs [options]

Read-only verification of Supabase Auth custom SMTP settings, hourly email
rate limit, and confirmation policy via the Supabase Management API.
Never sends emails, never mutates auth.users, and never prints secrets or emails.

Options:
  --project-ref=<ref>             Supabase project ref (default: SUPABASE_PROJECT_REF)
  --min-email-rate-limit=<n>      Minimum rate_limit_email_sent per hour (default: ${DEFAULT_MIN_EMAIL_RATE_LIMIT})
  --expected-autoconfirm=<bool>   Expected mailer_autoconfirm value: true|false (default: ${DEFAULT_EXPECTED_AUTOCONFIRM})
  --api-base-url=<url>            Supabase Management API base URL (default: ${DEFAULT_SUPABASE_API_BASE_URL})
  -h, --help                      Show this help message

Environment:
  SUPABASE_ACCESS_TOKEN           Required Supabase Management API access token (read-only auth config access)
  SUPABASE_PROJECT_REF            Required Supabase project ref (unless --project-ref is provided)
  SUPABASE_API_BASE_URL           Optional API base URL override`);
}

export function parseArgs(argv, env = process.env) {
  let projectRef = env.SUPABASE_PROJECT_REF?.trim() || "";
  let minEmailRateLimit = DEFAULT_MIN_EMAIL_RATE_LIMIT;
  let expectedAutoconfirm = DEFAULT_EXPECTED_AUTOCONFIRM;
  let apiBaseUrl = env.SUPABASE_API_BASE_URL?.trim() || DEFAULT_SUPABASE_API_BASE_URL;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      return null;
    } else if (arg.startsWith("--project-ref=")) {
      projectRef = arg.slice("--project-ref=".length).trim();
    } else if (arg === "--project-ref") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --project-ref.");
      projectRef = next.trim();
      i += 1;
    } else if (arg.startsWith("--min-email-rate-limit=")) {
      minEmailRateLimit = parsePositiveInt(
        arg.slice("--min-email-rate-limit=".length),
        "--min-email-rate-limit",
      );
    } else if (arg === "--min-email-rate-limit") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --min-email-rate-limit.");
      minEmailRateLimit = parsePositiveInt(next, "--min-email-rate-limit");
      i += 1;
    } else if (arg.startsWith("--expected-autoconfirm=")) {
      expectedAutoconfirm = parseBooleanFlag(
        arg.slice("--expected-autoconfirm=".length),
        "--expected-autoconfirm",
      );
    } else if (arg === "--expected-autoconfirm") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --expected-autoconfirm.");
      expectedAutoconfirm = parseBooleanFlag(next, "--expected-autoconfirm");
      i += 1;
    } else if (arg.startsWith("--api-base-url=")) {
      apiBaseUrl = arg.slice("--api-base-url=".length).trim();
    } else if (arg === "--api-base-url") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --api-base-url.");
      apiBaseUrl = next.trim();
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    projectRef,
    minEmailRateLimit,
    expectedAutoconfirm,
    apiBaseUrl: apiBaseUrl.replace(/\/+$/, ""),
  };
}

/**
 * Evaluates a Supabase Management API `/v1/projects/{ref}/config/auth` payload.
 * Never includes emails, passwords, tokens, or SMTP credentials in returned messages.
 */
export function evaluateAuthReadiness(
  config,
  {
    minEmailRateLimit = DEFAULT_MIN_EMAIL_RATE_LIMIT,
    expectedAutoconfirm = DEFAULT_EXPECTED_AUTOCONFIRM,
  } = {},
) {
  const errors = [];

  if (!config || typeof config !== "object") {
    return {
      ok: false,
      errors: ["Auth configuration response is empty or not a JSON object."],
      summary: null,
    };
  }

  const smtpHost =
    typeof config.smtp_host === "string" ? config.smtp_host.trim() : "";
  if (!smtpHost) {
    errors.push(
      "Custom SMTP is not configured: smtp_host is empty or null.",
    );
  }

  const smtpPort = parseSmtpPort(config.smtp_port);
  if (smtpPort === null) {
    errors.push(
      "Custom SMTP port is invalid or missing: smtp_port must be an integer between 1 and 65535.",
    );
  }

  const smtpAdminEmailRaw =
    typeof config.smtp_admin_email === "string"
      ? config.smtp_admin_email.trim()
      : "";
  const smtpAdminEmailValid =
    smtpAdminEmailRaw.length > 0 && EMAIL_SHAPE_RE.test(smtpAdminEmailRaw);
  if (!smtpAdminEmailValid) {
    errors.push(
      "Custom SMTP sender is not configured: smtp_admin_email is missing or invalid.",
    );
  }

  const rateLimitEmailSent = config.rate_limit_email_sent;
  if (
    typeof rateLimitEmailSent !== "number" ||
    !Number.isFinite(rateLimitEmailSent) ||
    rateLimitEmailSent < minEmailRateLimit
  ) {
    errors.push(
      `Email rate limit is too low: rate_limit_email_sent is ${typeof rateLimitEmailSent === "number" && Number.isFinite(rateLimitEmailSent) ? rateLimitEmailSent : "missing"}, expected at least ${minEmailRateLimit} emails/hour.`,
    );
  }

  if (config.mailer_autoconfirm !== expectedAutoconfirm) {
    errors.push(
      `Email confirmation policy mismatch: mailer_autoconfirm is ${JSON.stringify(config.mailer_autoconfirm)}, expected ${JSON.stringify(expectedAutoconfirm)}.`,
    );
  }

  if (
    expectedAutoconfirm === false &&
    config.mailer_allow_unverified_email_sign_ins !== false
  ) {
    errors.push(
      `Unverified email sign-in policy mismatch: mailer_allow_unverified_email_sign_ins is ${JSON.stringify(config.mailer_allow_unverified_email_sign_ins)}, expected false.`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      smtpHost: smtpHost || null,
      smtpPort,
      smtpAdminEmailConfigured: smtpAdminEmailValid,
      rateLimitEmailSent:
        typeof rateLimitEmailSent === "number" && Number.isFinite(rateLimitEmailSent)
          ? rateLimitEmailSent
          : null,
      mailerAutoconfirm:
        typeof config.mailer_autoconfirm === "boolean"
          ? config.mailer_autoconfirm
          : null,
      mailerAllowUnverifiedEmailSignIns:
        typeof config.mailer_allow_unverified_email_sign_ins === "boolean"
          ? config.mailer_allow_unverified_email_sign_ins
          : null,
    },
  };
}

export async function fetchAuthConfig({
  projectRef,
  accessToken,
  apiBaseUrl = DEFAULT_SUPABASE_API_BASE_URL,
  fetchImpl = fetch,
}) {
  if (!projectRef || !PROJECT_REF_RE.test(projectRef)) {
    throw new Error(
      "Invalid or missing SUPABASE_PROJECT_REF (expected alphanumeric project reference).",
    );
  }
  if (!accessToken || !accessToken.trim()) {
    throw new Error(
      "Missing SUPABASE_ACCESS_TOKEN for Supabase Management API authentication.",
    );
  }

  const base = apiBaseUrl.replace(/\/+$/, "");
  const url = `${base}/v1/projects/${encodeURIComponent(projectRef)}/config/auth`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken.trim()}`,
      "User-Agent": "oucop-2029-verify-auth-readiness",
    },
  });

  if (!response.ok) {
    throw new Error(
      `Supabase Management API GET /v1/projects/${projectRef}/config/auth failed with HTTP ${response.status}.`,
    );
  }

  return response.json();
}

export function formatReadinessSummary(projectRef, summary) {
  return (
    `Auth readiness OK (${projectRef}): ` +
    `smtp_host=${summary.smtpHost}, ` +
    `smtp_port=${summary.smtpPort}, ` +
    `smtp_admin_email=${summary.smtpAdminEmailConfigured ? "configured" : "missing"}, ` +
    `rate_limit_email_sent=${summary.rateLimitEmailSent}/hour, ` +
    `mailer_autoconfirm=${summary.mailerAutoconfirm}, ` +
    `mailer_allow_unverified_email_sign_ins=${summary.mailerAllowUnverifiedEmailSignIns}`
  );
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let options;
  try {
    options = parseArgs(argv, env);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
  if (!options) {
    return 0;
  }

  const accessToken = env.SUPABASE_ACCESS_TOKEN?.trim() || "";
  if (!options.projectRef) {
    console.error(
      "Auth readiness check FAILED: SUPABASE_PROJECT_REF is required (or pass --project-ref=<ref>).",
    );
    return 1;
  }
  if (!accessToken) {
    console.error(
      "Auth readiness check FAILED: SUPABASE_ACCESS_TOKEN is required.",
    );
    return 1;
  }

  let config;
  try {
    config = await fetchAuthConfig({
      projectRef: options.projectRef,
      accessToken,
      apiBaseUrl: options.apiBaseUrl,
    });
  } catch (error) {
    console.error(`Auth readiness check FAILED: ${error.message}`);
    return 1;
  }

  const result = evaluateAuthReadiness(config, {
    minEmailRateLimit: options.minEmailRateLimit,
    expectedAutoconfirm: options.expectedAutoconfirm,
  });

  if (!result.ok) {
    console.error(`Auth readiness check FAILED (${options.projectRef}):`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    return 1;
  }

  console.log(formatReadinessSummary(options.projectRef, result.summary));
  return 0;
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const exitCode = await main();
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
