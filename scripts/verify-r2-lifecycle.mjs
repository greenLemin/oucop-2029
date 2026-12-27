import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TARGET_BUCKET_BINDING = "COURSE_PDFS";
export const TARGET_BUCKET_NAME = "course-pdfs";
export const TARGET_RULE_ID = "abort-incomplete-multipart";
export const MAX_ABORT_AGE_SECONDS = 86_400;

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const WRANGLER_BIN_PATH = path.join(
  REPO_ROOT,
  "node_modules",
  "wrangler",
  "bin",
  "wrangler.js",
);

function stripJsoncComments(raw) {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  return out;
}

export function validateR2LifecyclePolicy(policy) {
  assert.ok(
    policy && typeof policy === "object" && Array.isArray(policy.rules),
    "r2-lifecycle.json must contain a top-level rules array.",
  );

  const matchingRule = policy.rules.find((rule) => {
    if (!rule || typeof rule !== "object") return false;
    if (rule.enabled !== true) return false;
    const prefix = rule.conditions?.prefix ?? "";
    if (prefix !== "") return false;
    const condition = rule.abortMultipartUploadsTransition?.condition;
    if (!condition || condition.type !== "Age") return false;
    return (
      typeof condition.maxAge === "number" &&
      Number.isInteger(condition.maxAge) &&
      condition.maxAge > 0 &&
      condition.maxAge <= MAX_ABORT_AGE_SECONDS
    );
  });

  assert.ok(
    matchingRule,
    `r2-lifecycle.json must define an enabled all-prefix abortMultipartUploadsTransition Age rule with maxAge <= ${MAX_ABORT_AGE_SECONDS} seconds (1 day).`,
  );

  return matchingRule;
}

export function verifyOfflineConfig(repoRoot = REPO_ROOT) {
  const wranglerPath = path.join(repoRoot, "wrangler.jsonc");
  const policyPath = path.join(repoRoot, "r2-lifecycle.json");
  const pkgPath = path.join(repoRoot, "package.json");

  const wranglerConfig = JSON.parse(
    stripJsoncComments(readFileSync(wranglerPath, "utf8")),
  );
  const buckets = Array.isArray(wranglerConfig.r2_buckets)
    ? wranglerConfig.r2_buckets
    : [];
  const courseBucket = buckets.find(
    (entry) =>
      entry?.binding === TARGET_BUCKET_BINDING &&
      entry?.bucket_name === TARGET_BUCKET_NAME,
  );
  assert.ok(
    courseBucket,
    `wrangler.jsonc must bind ${TARGET_BUCKET_BINDING} to R2 bucket '${TARGET_BUCKET_NAME}'.`,
  );

  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  const rule = validateR2LifecyclePolicy(policy);

  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  assert.equal(
    typeof pkg.scripts?.["r2:lifecycle:apply"],
    "string",
    "package.json must define the r2:lifecycle:apply script.",
  );
  assert.equal(
    typeof pkg.scripts?.["verify:r2-lifecycle"],
    "string",
    "package.json must define the verify:r2-lifecycle script.",
  );

  return { bucketName: TARGET_BUCKET_NAME, rule, policyPath };
}

function runWrangler(args) {
  assert.ok(
    existsSync(WRANGLER_BIN_PATH),
    `Missing local wrangler binary at ${WRANGLER_BIN_PATH}. Run "npm ci" first.`,
  );
  const result = spawnSync(process.execPath, [WRANGLER_BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: "pipe",
  });
  return result;
}

function main(argv) {
  const apply = argv.includes("--apply");
  const live = argv.includes("--live");
  const dryRun = argv.includes("--dry-run");

  const { bucketName, rule, policyPath } = verifyOfflineConfig();

  if (apply) {
    const relPolicy = path.relative(REPO_ROOT, policyPath);
    const wranglerArgs = [
      "r2",
      "bucket",
      "lifecycle",
      "set",
      bucketName,
      "--file",
      relPolicy,
      "--force",
    ];
    if (dryRun) {
      console.log(
        `[dry-run] wrangler ${wranglerArgs.join(" ")} (rule=${rule.id}, maxAge=${rule.abortMultipartUploadsTransition.condition.maxAge}s)`,
      );
      return;
    }
    const result = runWrangler(wranglerArgs);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
    console.log(
      `Applied R2 lifecycle policy '${rule.id}' (maxAge=${rule.abortMultipartUploadsTransition.condition.maxAge}s) to '${bucketName}'.`,
    );
    return;
  }

  if (live) {
    const result = runWrangler([
      "r2",
      "bucket",
      "lifecycle",
      "list",
      bucketName,
    ]);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
    assert.match(
      result.stdout,
      /Abort incomplete multipart uploads after 1 days/i,
      `Live R2 bucket '${bucketName}' is missing a 1-day AbortIncompleteMultipartUpload lifecycle rule. Run "npm run r2:lifecycle:apply".`,
    );
    console.log(
      `Live R2 lifecycle verification passed for '${bucketName}' (1-day AbortIncompleteMultipartUpload active).`,
    );
    return;
  }

  // Self-check that invalid policies are rejected.
  assert.throws(() => validateR2LifecyclePolicy({ rules: [] }));
  assert.throws(() =>
    validateR2LifecyclePolicy({
      rules: [
        {
          id: "too-long",
          enabled: true,
          conditions: { prefix: "" },
          abortMultipartUploadsTransition: {
            condition: { type: "Age", maxAge: 7 * 86_400 },
          },
        },
      ],
    }),
  );
  assert.throws(() =>
    validateR2LifecyclePolicy({
      rules: [
        {
          id: "disabled",
          enabled: false,
          conditions: { prefix: "" },
          abortMultipartUploadsTransition: {
            condition: { type: "Age", maxAge: 86_400 },
          },
        },
      ],
    }),
  );

  console.log(
    `R2 lifecycle config verified for '${bucketName}': rule='${rule.id}', maxAge=${rule.abortMultipartUploadsTransition.condition.maxAge}s (1 day).`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2));
}
