import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_BASE_URL = "https://oucop-2029.app";
export const DEFAULT_RETIRED_ALIAS_URL =
  "https://migration-oucop-2029.jacobalmeida200211.workers.dev";
export const DEFAULT_SUPABASE_API_BASE_URL = "https://api.supabase.com";

const PROJECT_REF_RE = /^[a-z0-9-]+$/i;
const HEX_SHA_RE = /^[0-9a-fA-F]{7,40}$/;
const SAFE_VERSION_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export const REQUIRED_SECURITY_HEADERS = Object.freeze({
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
});

export function normalizeExpectedAppVersion(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (HEX_SHA_RE.test(trimmed)) {
    return trimmed.slice(0, 7).toLowerCase();
  }
  return trimmed;
}

export function printUsage() {
  console.log(`Usage: node scripts/verify-worker-parity.mjs [options]

Strictly read-only live verification of Cloudflare Worker version parity,
security headers, POST-only /signout enforcement, retired migration alias
status, and optional Supabase Auth uri_allow_list hygiene.

Options:
  --base-url=<url>                 Target origin to verify (default: ${DEFAULT_BASE_URL})
  --expected-app-version=<sha>     Expected X-App-Version header (7-40 hex SHA or version string)
  --expected-worker-version=<id>   Expected X-Worker-Version header (Cloudflare version ID)
  --retired-alias-url=<url>        Retired Workers alias URL that must not serve HTTP 200
                                   (default: ${DEFAULT_RETIRED_ALIAS_URL})
  --skip-retired-alias             Skip checking the retired migration alias URL
  --project-ref=<ref>              Supabase project ref (default: SUPABASE_PROJECT_REF)
  --api-base-url=<url>             Supabase Management API base URL (default: ${DEFAULT_SUPABASE_API_BASE_URL})
  -h, --help                       Show this help message

Environment:
  BASE_URL                         Optional default for --base-url
  EXPECTED_APP_VERSION             Optional default for --expected-app-version
  EXPECTED_WORKER_VERSION          Optional default for --expected-worker-version
  RETIRED_ALIAS_URL                Optional default for --retired-alias-url
  SUPABASE_ACCESS_TOKEN            Optional read-only Supabase Management API token
  SUPABASE_PROJECT_REF             Optional Supabase project ref (checked when token is also set)
  SUPABASE_API_BASE_URL            Optional Supabase Management API base URL override`);
}

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  let baseUrl = env?.BASE_URL?.trim() || DEFAULT_BASE_URL;
  let expectedAppVersion = env?.EXPECTED_APP_VERSION?.trim() || "";
  let expectedWorkerVersion = env?.EXPECTED_WORKER_VERSION?.trim() || "";
  let retiredAliasUrl =
    env?.RETIRED_ALIAS_URL !== undefined
      ? env.RETIRED_ALIAS_URL.trim()
      : DEFAULT_RETIRED_ALIAS_URL;
  let skipRetiredAlias = false;
  let projectRef = env?.SUPABASE_PROJECT_REF?.trim() || "";
  let apiBaseUrl =
    env?.SUPABASE_API_BASE_URL?.trim() || DEFAULT_SUPABASE_API_BASE_URL;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      return null;
    } else if (arg === "--skip-retired-alias") {
      skipRetiredAlias = true;
    } else if (arg.startsWith("--base-url=")) {
      baseUrl = arg.slice("--base-url=".length).trim();
    } else if (arg === "--base-url") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --base-url.");
      baseUrl = next.trim();
      i += 1;
    } else if (arg.startsWith("--expected-app-version=")) {
      expectedAppVersion = arg.slice("--expected-app-version=".length).trim();
    } else if (arg === "--expected-app-version") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --expected-app-version.");
      expectedAppVersion = next.trim();
      i += 1;
    } else if (arg.startsWith("--expected-worker-version=")) {
      expectedWorkerVersion = arg
        .slice("--expected-worker-version=".length)
        .trim();
    } else if (arg === "--expected-worker-version") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --expected-worker-version.");
      expectedWorkerVersion = next.trim();
      i += 1;
    } else if (arg.startsWith("--retired-alias-url=")) {
      retiredAliasUrl = arg.slice("--retired-alias-url=".length).trim();
    } else if (arg === "--retired-alias-url") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --retired-alias-url.");
      retiredAliasUrl = next.trim();
      i += 1;
    } else if (arg.startsWith("--project-ref=")) {
      projectRef = arg.slice("--project-ref=".length).trim();
    } else if (arg === "--project-ref") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing value for --project-ref.");
      projectRef = next.trim();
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

  if (!baseUrl) {
    throw new Error("Base URL must not be empty.");
  }
  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid --base-url "${baseUrl}".`);
  }

  if (!skipRetiredAlias && retiredAliasUrl) {
    try {
      new URL(retiredAliasUrl);
    } catch {
      throw new Error(`Invalid --retired-alias-url "${retiredAliasUrl}".`);
    }
  }

  return {
    baseUrl: parsedBase.origin,
    expectedAppVersion: normalizeExpectedAppVersion(expectedAppVersion),
    expectedWorkerVersion: expectedWorkerVersion || null,
    retiredAliasUrl: skipRetiredAlias
      ? null
      : retiredAliasUrl
        ? new URL(retiredAliasUrl).origin
        : null,
    projectRef: projectRef || null,
    apiBaseUrl: apiBaseUrl.replace(/\/+$/, ""),
  };
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(value) ? value.join(", ") : String(value);
    }
  }
  return null;
}

function getSetCookies(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const raw = getHeader(headers, "set-cookie");
  return raw ? [raw] : [];
}

export function evaluateRouteSecurityAndVersion(
  route,
  { status, headers },
  {
    expectedStatus = 200,
    expectedAppVersion = null,
    expectedWorkerVersion = null,
  } = {},
) {
  const errors = [];

  if (status !== expectedStatus) {
    errors.push(
      `${route}: expected HTTP ${expectedStatus}, received HTTP ${status}.`,
    );
  }

  const csp = getHeader(headers, "content-security-policy")?.trim() ?? "";
  if (!csp) {
    errors.push(`${route}: missing Content-Security-Policy header.`);
  } else {
    if (!csp.includes("default-src 'self'")) {
      errors.push(
        `${route}: Content-Security-Policy is missing "default-src 'self'".`,
      );
    }
    if (!csp.includes("frame-ancestors 'none'")) {
      errors.push(
        `${route}: Content-Security-Policy is missing "frame-ancestors 'none'".`,
      );
    }
  }

  for (const [headerName, expectedValue] of Object.entries(
    REQUIRED_SECURITY_HEADERS,
  )) {
    const actual = getHeader(headers, headerName)?.trim() ?? "";
    if (!actual) {
      errors.push(`${route}: missing ${headerName} header.`);
    } else if (actual.toLowerCase() !== expectedValue.toLowerCase()) {
      errors.push(
        `${route}: ${headerName} is "${actual}", expected "${expectedValue}".`,
      );
    }
  }

  const appVersion = getHeader(headers, "x-app-version")?.trim() ?? "";
  if (!appVersion || !SAFE_VERSION_RE.test(appVersion)) {
    errors.push(`${route}: missing or invalid X-App-Version header.`);
  } else if (expectedAppVersion && appVersion !== expectedAppVersion) {
    errors.push(
      `${route}: X-App-Version is "${appVersion}", expected "${expectedAppVersion}".`,
    );
  }

  const workerVersion = getHeader(headers, "x-worker-version")?.trim() ?? "";
  if (!workerVersion || !SAFE_VERSION_RE.test(workerVersion)) {
    errors.push(`${route}: missing or invalid X-Worker-Version header.`);
  } else if (expectedWorkerVersion && workerVersion !== expectedWorkerVersion) {
    errors.push(
      `${route}: X-Worker-Version is "${workerVersion}", expected "${expectedWorkerVersion}".`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    appVersion: appVersion || null,
    workerVersion: workerVersion || null,
  };
}

export function evaluateSignoutProbe(
  { status, headers },
  { expectedAppVersion = null, expectedWorkerVersion = null } = {},
) {
  const base = evaluateRouteSecurityAndVersion(
    "GET /signout",
    { status, headers },
    {
      expectedStatus: 405,
      expectedAppVersion,
      expectedWorkerVersion,
    },
  );
  const errors = [...base.errors];

  const allow = getHeader(headers, "allow")?.trim() ?? "";
  if (allow.toUpperCase() !== "POST") {
    errors.push(
      `GET /signout: Allow header is ${allow ? `"${allow}"` : "missing"}, expected "POST".`,
    );
  }

  const setCookies = getSetCookies(headers);
  const clearedSessionCookie = setCookies.some((cookie) =>
    /\boucop_(?:access|refresh)=/i.test(cookie),
  );
  if (clearedSessionCookie) {
    errors.push(
      "GET /signout: response unexpectedly emitted Set-Cookie for oucop_access or oucop_refresh.",
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    appVersion: base.appVersion,
    workerVersion: base.workerVersion,
  };
}

export function evaluateRetiredAliasProbe(aliasUrl, { status = null, error = null } = {}) {
  if (error) {
    return {
      ok: true,
      errors: [],
      detail: `unreachable (${error.name || "NetworkError"})`,
    };
  }
  if (status === 200) {
    return {
      ok: false,
      errors: [
        `Retired alias ${aliasUrl} still responds with HTTP 200; disable preview_urls and retire the migration alias.`,
      ],
      detail: "HTTP 200 (still active)",
    };
  }
  return {
    ok: true,
    errors: [],
    detail: `HTTP ${status} (retired)`,
  };
}

export function parseUriAllowList(raw) {
  if (Array.isArray(raw)) {
    return raw
      .filter((entry) => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return [];
}

export function evaluateSupabaseUriAllowList(
  config,
  {
    baseUrl = DEFAULT_BASE_URL,
    retiredAliasUrl = DEFAULT_RETIRED_ALIAS_URL,
  } = {},
) {
  const errors = [];
  if (!config || typeof config !== "object") {
    return {
      ok: false,
      errors: ["Supabase Auth config response is empty or not a JSON object."],
      entries: [],
    };
  }

  const entries = parseUriAllowList(config.uri_allow_list);
  const expectedSigninUri = `${new URL(baseUrl).origin}/signin`;
  const retiredHost = retiredAliasUrl
    ? new URL(retiredAliasUrl).host.toLowerCase()
    : null;

  if (!entries.includes(expectedSigninUri)) {
    errors.push(
      `Supabase Auth uri_allow_list is missing expected redirect URI "${expectedSigninUri}".`,
    );
  }

  if (retiredHost) {
    const staleEntries = entries.filter((entry) => {
      try {
        return new URL(entry).host.toLowerCase() === retiredHost;
      } catch {
        return entry.toLowerCase().includes(retiredHost);
      }
    });
    if (staleEntries.length > 0) {
      errors.push(
        `Supabase Auth uri_allow_list still contains retired migration alias entries: ${staleEntries.join(", ")}.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    entries,
  };
}

export async function fetchSupabaseAuthConfig({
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
      "User-Agent": "oucop-2029-verify-worker-parity",
    },
  });

  if (!response.ok) {
    throw new Error(
      `Supabase Management API GET /v1/projects/${projectRef}/config/auth failed with HTTP ${response.status}.`,
    );
  }

  return response.json();
}

export async function runWorkerParityChecks(
  options,
  { env = process.env, fetchImpl = fetch } = {},
) {
  const errors = [];
  const summary = {
    baseUrl: options.baseUrl,
    appVersion: null,
    workerVersion: null,
    retiredAlias: "skipped",
    supabaseAuthAllowList: "skipped",
  };

  // 1. Probe GET /, GET /api/session, and GET /signout (strictly read-only, redirect: "manual")
  const [rootRes, sessionRes, signoutRes] = await Promise.all([
    fetchImpl(`${options.baseUrl}/`, { method: "GET", redirect: "manual" }),
    fetchImpl(`${options.baseUrl}/api/session`, {
      method: "GET",
      redirect: "manual",
    }),
    fetchImpl(`${options.baseUrl}/signout`, {
      method: "GET",
      redirect: "manual",
    }),
  ]);

  const rootCheck = evaluateRouteSecurityAndVersion("GET /", rootRes, {
    expectedStatus: 200,
    expectedAppVersion: options.expectedAppVersion,
    expectedWorkerVersion: options.expectedWorkerVersion,
  });
  const sessionCheck = evaluateRouteSecurityAndVersion(
    "GET /api/session",
    sessionRes,
    {
      expectedStatus: 200,
      expectedAppVersion: options.expectedAppVersion,
      expectedWorkerVersion: options.expectedWorkerVersion,
    },
  );
  const signoutCheck = evaluateSignoutProbe(signoutRes, {
    expectedAppVersion: options.expectedAppVersion,
    expectedWorkerVersion: options.expectedWorkerVersion,
  });

  errors.push(...rootCheck.errors, ...sessionCheck.errors, ...signoutCheck.errors);

  summary.appVersion = rootCheck.appVersion;
  summary.workerVersion = rootCheck.workerVersion;

  if (
    rootCheck.appVersion &&
    sessionCheck.appVersion &&
    rootCheck.appVersion !== sessionCheck.appVersion
  ) {
    errors.push(
      `Version mismatch between GET / (${rootCheck.appVersion}) and GET /api/session (${sessionCheck.appVersion}).`,
    );
  }
  if (
    rootCheck.workerVersion &&
    sessionCheck.workerVersion &&
    rootCheck.workerVersion !== sessionCheck.workerVersion
  ) {
    errors.push(
      `Worker version mismatch between GET / (${rootCheck.workerVersion}) and GET /api/session (${sessionCheck.workerVersion}).`,
    );
  }

  // 2. Probe retired migration alias (must not serve HTTP 200)
  if (options.retiredAliasUrl) {
    let aliasResult;
    try {
      const aliasRes = await fetchImpl(`${options.retiredAliasUrl}/`, {
        method: "GET",
        redirect: "manual",
      });
      aliasResult = evaluateRetiredAliasProbe(options.retiredAliasUrl, {
        status: aliasRes.status,
      });
    } catch (error) {
      aliasResult = evaluateRetiredAliasProbe(options.retiredAliasUrl, {
        error,
      });
    }
    summary.retiredAlias = aliasResult.detail;
    errors.push(...aliasResult.errors);
  }

  // 3. Optional Supabase Auth uri_allow_list check (when both token and projectRef are set)
  const accessToken = env?.SUPABASE_ACCESS_TOKEN?.trim() || "";
  if (accessToken && options.projectRef) {
    try {
      const authConfig = await fetchSupabaseAuthConfig({
        projectRef: options.projectRef,
        accessToken,
        apiBaseUrl: options.apiBaseUrl,
        fetchImpl,
      });
      const allowListCheck = evaluateSupabaseUriAllowList(authConfig, {
        baseUrl: options.baseUrl,
        retiredAliasUrl: options.retiredAliasUrl ?? DEFAULT_RETIRED_ALIAS_URL,
      });
      summary.supabaseAuthAllowList = allowListCheck.ok
        ? `OK (${allowListCheck.entries.length} entries)`
        : "FAILED";
      errors.push(...allowListCheck.errors);
    } catch (error) {
      summary.supabaseAuthAllowList = "FAILED";
      errors.push(error.message);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary,
  };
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

  let result;
  try {
    result = await runWorkerParityChecks(options, { env });
  } catch (error) {
    console.error(`Worker parity check FAILED: ${error.message}`);
    return 1;
  }

  if (!result.ok) {
    console.error(`Worker parity check FAILED (${options.baseUrl}):`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    return 1;
  }

  console.log(
    `Worker parity OK (${result.summary.baseUrl}): ` +
      `app=${result.summary.appVersion}, ` +
      `worker=${result.summary.workerVersion}, ` +
      `retired_alias=${result.summary.retiredAlias}, ` +
      `supabase_uri_allow_list=${result.summary.supabaseAuthAllowList}`,
  );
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
