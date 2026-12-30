import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ALL_COURSE_IDS,
  DEFAULT_PREVIEW_URL,
  resolveSmokeCourses,
  resolveTargetUrl,
} from "./lib/smoke-config.mjs";
import { verificationTarget } from "./migration/verification-target.mjs";

const PINNED_PREVIEW =
  "https://pr-123-oucop-2029.jacobalmeida200211.workers.dev";
const PRODUCTION = "https://oucop-2029.app";
const LOCAL = "http://127.0.0.1:8787";

function expectRejected(fn, message) {
  assert.throws(fn, Error, message);
}

// Only the pinned account segment is accepted for preview Workers URLs.
const evilHosts = [
  "https://migration-oucop-2029.attacker.workers.dev",
  "https://migration-oucop-2029.jacobalmeida200211.workers.dev.evil.example",
  "https://migration-oucop-2029.jacobalmeida200211.evil.workers.dev",
  "https://migration-oucop-2029-oucop-2029.attacker.workers.dev",
  "https://oucop-2029.attacker.workers.dev",
];
for (const evil of evilHosts) {
  expectRejected(() => verificationTarget(evil), `verificationTarget allowed ${evil}`);
  expectRejected(
    () => resolveTargetUrl({ mode: "read-only", argv: [evil], env: {} }),
    `read-only target allowed ${evil}`,
  );
  expectRejected(
    () => resolveTargetUrl({ mode: "mutating", argv: [evil], env: {} }),
    `mutating target allowed ${evil}`,
  );
}

// Allowed origins follow verificationTarget, with production blocked for mutating checks.
for (const mode of ["read-only", "mutating"]) {
  assert.equal(
    resolveTargetUrl({ mode, argv: [PINNED_PREVIEW], env: {} }),
    PINNED_PREVIEW,
  );
  assert.equal(resolveTargetUrl({ mode, argv: [LOCAL], env: {} }), LOCAL);
}
assert.equal(
  resolveTargetUrl({ mode: "read-only", argv: [PRODUCTION], env: {} }),
  PRODUCTION,
);
expectRejected(
  () => resolveTargetUrl({ mode: "mutating", argv: [PRODUCTION], env: {} }),
  "mutating target allowed production",
);
assert.equal(DEFAULT_PREVIEW_URL, null);
expectRejected(
  () => resolveTargetUrl({ mode: "mutating", argv: [], env: {} }),
  "mutating target must require an explicit preview or local URL",
);
expectRejected(
  () => resolveTargetUrl({ mode: "read-only", argv: [], env: {} }),
  "read-only target must require an explicit URL",
);
expectRejected(
  () => resolveTargetUrl({ mode: "read-only", argv: ["http://127.0.0.2:8787"], env: {} }),
  "target allowed non-127.0.0.1 local host",
);
expectRejected(
  () => resolveTargetUrl({ mode: "read-only", argv: [`${PINNED_PREVIEW}/path`], env: {} }),
  "target allowed path suffix",
);

const activeCourses = resolveSmokeCourses({ env: {} });
assert.ok(activeCourses.length > 0);
assert.ok(!activeCourses.includes("public-health-policy"));
assert.deepEqual(
  resolveSmokeCourses({ env: { INCLUDE_INACTIVE_COURSES: "1" } }),
  [...ALL_COURSE_IDS],
);
assert.ok(ALL_COURSE_IDS.includes("public-health-policy"));

// Explicit inactive course filters must fail clearly instead of silently running zero tests.
const guestScript = fileURLToPath(new URL("./migration/guest.mjs", import.meta.url));
const env = { ...process.env };
delete env.INCLUDE_INACTIVE_COURSES;
delete env.BASE_URL;
delete env.PREVIEW_URL;
const inactiveResult = spawnSync(
  process.execPath,
  [guestScript, PINNED_PREVIEW, "public-health-policy"],
  { encoding: "utf8", env },
);
assert.notEqual(inactiveResult.status, 0, "inactive course filter exited successfully");
assert.match(
  inactiveResult.stderr,
  /INCLUDE_INACTIVE_COURSES=1/,
  "inactive course filter did not explain how to include inactive courses",
);

console.log("Smoke config allowlist and course manifest checks passed");
