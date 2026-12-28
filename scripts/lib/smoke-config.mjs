import { readFileSync } from "node:fs";
import { verificationTarget } from "../migration/verification-target.mjs";

export const DEFAULT_PREVIEW_URL = null;

const PRODUCTION_HOST = "oucop-2029.app";
const PREVIEW_URL_EXAMPLE =
  "https://*-oucop-2029.jacobalmeida200211.workers.dev";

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
 * Priority: --base-url=<url>, positional URL argument, BASE_URL, PREVIEW_URL.
 * No implicit default preview URL is used; callers must pass an explicit target.
 *
 * Allowed origins come from verificationTarget: production, Cloudflare Workers
 * preview URLs for the pinned jacobalmeida200211 account, and local Workers on
 * http://127.0.0.1:<port>.
 *
 * Policies:
 * - "read-only": allows any verificationTarget origin
 * - "mutating": rejects production; allows pinned preview URLs and local Workers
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
  const candidate = cliCandidate ?? envBase ?? envPreview ?? DEFAULT_PREVIEW_URL;
  if (typeof candidate !== "string" || !candidate.trim()) {
    if (mode === "mutating") {
      throw new Error(
        `Target URL is required for mutating smoke checks. Pass --base-url=<url> (or set BASE_URL / PREVIEW_URL) to a Cloudflare Workers preview URL (${PREVIEW_URL_EXAMPLE}) or a local Worker on http://127.0.0.1:<port>.`,
      );
    }
    throw new Error(
      `Target URL is required for read-only smoke checks. Pass --base-url=<url> (or set BASE_URL / PREVIEW_URL) to https://${PRODUCTION_HOST}, a Cloudflare Workers preview URL (${PREVIEW_URL_EXAMPLE}), or a local Worker on http://127.0.0.1:<port>.`,
    );
  }
  const raw = candidate.trim();

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Invalid target URL "${raw}". Expected an https:// OUCOP origin or a local Worker on http://127.0.0.1:<port>.`,
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Target URL "${raw}" must not include embedded credentials.`);
  }

  const isLocal = parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(isLocal && parsed.protocol === "http:")) {
    throw new Error(
      `Target URL "${raw}" must use https:// (received "${parsed.protocol}").`,
    );
  }

  if (!isLocal && parsed.port !== "") {
    throw new Error(`Target URL "${raw}" must not specify a custom port.`);
  }

  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      `Target URL "${raw}" must be an origin without path, query, or hash suffixes.`,
    );
  }

  let origin;
  try {
    origin = verificationTarget(parsed.origin);
  } catch {
    if (mode === "mutating") {
      throw new Error(
        `Mutating smoke checks only allow Cloudflare Workers preview URLs (${PREVIEW_URL_EXAMPLE}) or a local Worker on http://127.0.0.1:<port>; received "${parsed.origin}".`,
      );
    }
    throw new Error(
      `Read-only smoke checks only allow Cloudflare Workers preview URLs (${PREVIEW_URL_EXAMPLE}), https://${PRODUCTION_HOST}, or a local Worker on http://127.0.0.1:<port>; received "${parsed.origin}".`,
    );
  }

  if (mode === "mutating" && parsed.hostname === PRODUCTION_HOST) {
    throw new Error(
      `Refusing to run mutating smoke checks against production origin "https://${PRODUCTION_HOST}". Target a Cloudflare Workers preview URL (${PREVIEW_URL_EXAMPLE}) instead.`,
    );
  }

  return origin;
}
