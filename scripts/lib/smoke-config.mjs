import { readFileSync } from "node:fs";

export const DEFAULT_PREVIEW_URL =
  "https://migration-oucop-2029.jacobalmeida200211.workers.dev";

const PRODUCTION_HOST = "oucop-2029.app";
const PREVIEW_WORKERS_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-oucop-2029\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.workers\.dev$/;

const courseStatus = JSON.parse(
  readFileSync(new URL("../../lib/finals/course-status.json", import.meta.url), "utf8"),
);

export const ALL_COURSE_IDS = Object.freeze([...courseStatus.courseIds]);
const INACTIVE_COURSE_IDS = new Set(courseStatus.inactiveCourseIds);

/**
 * Resolve the ordered list of course IDs to test in smoke scripts.
 * Excludes inactive courses unless INCLUDE_INACTIVE_COURSES=1 is set.
 */
export function resolveSmokeCourses({ env = process.env } = {}) {
  if (env?.INCLUDE_INACTIVE_COURSES === "1") {
    return [...ALL_COURSE_IDS];
  }
  return ALL_COURSE_IDS.filter((id) => !INACTIVE_COURSE_IDS.has(id));
}

function extractCliBaseUrl(argv) {
  let flagUrl;
  let positionalUrl;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-url") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --base-url");
      }
      flagUrl = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--base-url=")) {
      const value = arg.slice("--base-url=".length);
      if (!value.trim()) {
        throw new Error("Missing value for --base-url");
      }
      flagUrl = value;
      continue;
    }
    if (!arg.startsWith("-") && positionalUrl === undefined) {
      positionalUrl = arg;
    }
  }

  return flagUrl ?? positionalUrl;
}

/**
 * Resolve and validate the target base URL for smoke scripts.
 * Priority: --base-url=<url>, positional URL argument, BASE_URL, PREVIEW_URL,
 * then the default migration preview URL.
 *
 * Policies:
 * - "read-only": allows Cloudflare Workers preview URLs and https://oucop-2029.app
 * - "mutating": allows only Cloudflare Workers preview URLs
 */
export function resolveTargetUrl({
  mode,
  argv = process.argv.slice(2),
  env = process.env,
} = {}) {
  if (mode !== "read-only" && mode !== "mutating") {
    throw new Error(
      `Invalid target URL policy mode "${mode}". Expected "read-only" or "mutating".`,
    );
  }

  const cliCandidate = extractCliBaseUrl(argv);
  const envBase = env?.BASE_URL?.trim() || undefined;
  const envPreview = env?.PREVIEW_URL?.trim() || undefined;
  const raw = (cliCandidate ?? envBase ?? envPreview ?? DEFAULT_PREVIEW_URL).trim();

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid target URL "${raw}". Expected an https:// origin.`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(
      `Target URL "${raw}" must use https:// (received "${parsed.protocol}").`,
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Target URL "${raw}" must not include embedded credentials.`);
  }

  if (parsed.port !== "") {
    throw new Error(`Target URL "${raw}" must not specify a custom port.`);
  }

  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      `Target URL "${raw}" must be an origin without path, query, or hash suffixes.`,
    );
  }

  const host = parsed.hostname;
  const isPreviewWorkersHost = PREVIEW_WORKERS_HOST_RE.test(host);
  const isProductionHost = host === PRODUCTION_HOST;

  if (mode === "mutating") {
    if (isProductionHost) {
      throw new Error(
        `Refusing to run mutating smoke checks against production origin "https://${PRODUCTION_HOST}". Target a Cloudflare Workers preview URL (*-oucop-2029.*.workers.dev) instead.`,
      );
    }
    if (!isPreviewWorkersHost) {
      throw new Error(
        `Mutating smoke checks only allow Cloudflare Workers preview URLs (https://*-oucop-2029.*.workers.dev); received "${parsed.origin}".`,
      );
    }
  } else if (!isPreviewWorkersHost && !isProductionHost) {
    throw new Error(
      `Read-only smoke checks only allow Cloudflare Workers preview URLs (https://*-oucop-2029.*.workers.dev) or https://${PRODUCTION_HOST}; received "${parsed.origin}".`,
    );
  }

  return parsed.origin;
}
