import { readdirSync, readFileSync } from "node:fs";
import { ALL_VERIFY_CHECKS, STAGE_VERIFY_CHECKS } from "./run-verify.mjs";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const workflow = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);
const scriptsDirUrl = new URL(".", import.meta.url);

// Explicit manifest of scripts/verify-*.{ts,mjs} files intentionally excluded
// from ALL_VERIFY_CHECKS (offline CI gate). Every non-offline script on disk
// must be categorized here; adding an unregistered script or leaving a stale or
// duplicate entry fails verify:ci-parity.
const NON_OFFLINE_VERIFY_SCRIPTS = {
  // Live or secret-dependent probes
  "verify-auth-readiness.mjs": "live-probe",
  "verify-chat-models.ts": "live-probe",
  "verify-classmate-ready.mjs": "live-probe",
  "verify-finals-rag-imported.mjs": "live-probe",
  "verify-live-ai-and-parity.mjs": "live-probe",
  "verify-live-banks.mjs": "live-probe",
  "verify-private-chat-files.mjs": "live-probe",
  "verify-schema-parity.mjs": "live-probe",
  "verify-workspace-retrieval.mjs": "live-probe",

  // Node module loader hook helpers imported by offline suites
  "verify-guest-import-hooks.mjs": "loader-hook",
  "verify-quote-quality-hooks.mjs": "loader-hook",

  // CI parity guard itself (invoked directly by CI checks job)
  "verify-ci-parity.mjs": "ci-parity-guard",

  // Migration linter self-tests (invoked by .github/workflows/supabase-migrations-ci.yml)
  "verify-migrations.test.mjs": "secondary-workflow",
};

const VALID_EXCLUSION_CATEGORIES = new Set([
  "local-worker",
  "live-probe",
  "loader-hook",
  "ci-parity-guard",
  "secondary-workflow",
]);

function normalizeCommand(command) {
  return command.trim().replace(/^npx\s+/, "").replace(/\s+/g, " ");
}

function expandScript(name, seen = new Set()) {
  if (seen.has(name)) {
    throw new Error(`Recursive package script: ${name}`);
  }
  const script = packageJson.scripts?.[name];
  if (typeof script !== "string") {
    throw new Error(`Unknown package script: ${name}`);
  }
  const nextSeen = new Set(seen);
  nextSeen.add(name);
  return script
    .split("&&")
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => expandCommand(part, nextSeen));
}

function expandCommand(command, seen = new Set()) {
  const match = /^npm run ([^\s]+)$/.exec(command.trim());
  if (match) {
    return expandScript(match[1], seen);
  }
  const normalized = normalizeCommand(command);
  const tokens = normalized.split(" ");
  if (tokens[0] === "node" && tokens[1] === "scripts/run-verify.mjs") {
    let stage = "all";
    for (let i = 2; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.startsWith("--stage=")) {
        stage = token.slice("--stage=".length);
      } else if (token === "--stage") {
        const next = tokens[i + 1];
        if (!next) {
          throw new Error(`Missing value for --stage in command: ${normalized}`);
        }
        stage = next;
        i += 1;
      }
    }
    if (!Object.hasOwn(STAGE_VERIFY_CHECKS, stage)) {
      throw new Error(`Unknown run-verify stage "${stage}" in command: ${normalized}`);
    }
    const checks = STAGE_VERIFY_CHECKS[stage];
    return checks.map((check) =>
      normalizeCommand([check.bin, ...check.args].join(" ")),
    );
  }
  return [normalized];
}

const expected = (packageJson.scripts?.["verify:ai-exam"] ?? "")
  .split("&&")
  .map((part) => part.trim())
  .filter(Boolean)
  .flatMap((part) => expandCommand(part));

const ciCommands = [];
const runLine = /^\s*(?:-\s*)?run:\s*(.+)$/;
for (const line of workflow.split("\n")) {
  const match = runLine.exec(line);
  if (!match) continue;
  const command = match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  if (!command || command === "|" || command === ">") {
    throw new Error("Unexpected multiline run step in ci.yml");
  }
  ciCommands.push(...expandCommand(command));
}

const covered = new Set(ciCommands);
const missing = [...new Set(expected)].filter((command) => !covered.has(command));

if (expected.length === 0) {
  throw new Error("package.json verify:ai-exam script is missing or empty");
}

// Filesystem manifest check: every scripts/verify-*.{ts,mjs} file on disk must
// be either registered in ALL_VERIFY_CHECKS or categorized in NON_OFFLINE_VERIFY_SCRIPTS.
const verifyFilePattern = /^verify-.*\.(?:ts|mjs)$/;
const verifyArgPattern = /^(?:\.\/)?scripts\/(verify-.*\.(?:ts|mjs))$/;

const diskVerifyScripts = new Set(
  readdirSync(scriptsDirUrl, { withFileTypes: true })
    .filter((entry) => entry.isFile() && verifyFilePattern.test(entry.name))
    .map((entry) => entry.name)
    .sort(),
);

const registeredVerifyScripts = new Set();
for (const check of ALL_VERIFY_CHECKS) {
  for (const arg of check.args) {
    const match = verifyArgPattern.exec(arg);
    if (match) {
      registeredVerifyScripts.add(match[1]);
    }
  }
}

const excludedEntries = Object.entries(NON_OFFLINE_VERIFY_SCRIPTS);
const excludedVerifyScripts = new Set(Object.keys(NON_OFFLINE_VERIFY_SCRIPTS));

const unregisteredScripts = [...diskVerifyScripts]
  .filter((name) => !registeredVerifyScripts.has(name) && !excludedVerifyScripts.has(name))
  .sort();
const staleExclusions = [...excludedVerifyScripts]
  .filter((name) => !diskVerifyScripts.has(name))
  .sort();
const duplicateExclusions = [...excludedVerifyScripts]
  .filter((name) => registeredVerifyScripts.has(name))
  .sort();
const invalidCategories = excludedEntries
  .filter(([, category]) => !VALID_EXCLUSION_CATEGORIES.has(category))
  .map(([name, category]) => `${name} (${category})`)
  .sort();
const disallowedLocalWorkerSuites = excludedEntries
  .filter(([name, category]) => {
    if (category !== "local-worker" || !diskVerifyScripts.has(name)) {
      return false;
    }
    const source = readFileSync(new URL(name, scriptsDirUrl), "utf8");
    const usesMiniflare = /\bfrom\s+["']miniflare["']|\bnew\s+Miniflare\b/.test(source);
    const usesLegacyD1 = /\bd1Databases\b/.test(source);
    const usesSupabaseEraFixture =
      /\bSUPABASE_URL\b|fixture-guest-import\.mjs/.test(source);
    return usesMiniflare && (!usesLegacyD1 || usesSupabaseEraFixture);
  })
  .map(([name]) => name)
  .sort();

const LEGACY_BINDING_PATTERNS = [
  { label: "d1Databases", pattern: /\bd1Databases\b/ },
  { label: "drizzle/", pattern: /drizzle\// },
  { label: 'r2Buckets: ["BUCKET"]', pattern: /r2Buckets\s*:\s*\[\s*["']BUCKET["']\s*\]/ },
  { label: "oai-authenticated-user-id", pattern: /oai-authenticated-user-id/ },
];

const legacyBindingViolations = [];
for (const name of [...diskVerifyScripts].sort()) {
  if (name === "verify-ci-parity.mjs") continue;
  const source = readFileSync(new URL(name, scriptsDirUrl), "utf8");
  for (const { label, pattern } of LEGACY_BINDING_PATTERNS) {
    if (pattern.test(source)) {
      legacyBindingViolations.push(`scripts/${name} (${label})`);
    }
  }
}

let failed = false;

if (legacyBindingViolations.length > 0) {
  failed = true;
  console.error(
    "Legacy D1/BUCKET/proxy-header references found in scripts/verify-*.{ts,mjs} (migrate to scripts/lib/supabase-worker-fixture.mjs and COURSE_PDFS):",
  );
  for (const entry of legacyBindingViolations) {
    console.error(`  - ${entry}`);
  }
}

if (missing.length > 0) {
  failed = true;
  console.error("CI is missing commands from verify:ai-exam:");
  for (const command of missing) {
    console.error(`  - ${command}`);
  }
}

if (unregisteredScripts.length > 0) {
  failed = true;
  console.error(
    "Unregistered verification scripts found in scripts/ (register in ALL_VERIFY_CHECKS in scripts/run-verify.mjs or categorize in NON_OFFLINE_VERIFY_SCRIPTS in scripts/verify-ci-parity.mjs):",
  );
  for (const name of unregisteredScripts) {
    console.error(`  - scripts/${name}`);
  }
}

if (staleExclusions.length > 0) {
  failed = true;
  console.error(
    "Stale entries in NON_OFFLINE_VERIFY_SCRIPTS (file no longer exists in scripts/):",
  );
  for (const name of staleExclusions) {
    console.error(`  - scripts/${name}`);
  }
}

if (duplicateExclusions.length > 0) {
  failed = true;
  console.error(
    "Duplicate entries in NON_OFFLINE_VERIFY_SCRIPTS (already registered in ALL_VERIFY_CHECKS):",
  );
  for (const name of duplicateExclusions) {
    console.error(`  - scripts/${name}`);
  }
}

if (invalidCategories.length > 0) {
  failed = true;
  console.error(
    `Invalid exclusion categories in NON_OFFLINE_VERIFY_SCRIPTS (expected one of: ${[...VALID_EXCLUSION_CATEGORIES].join(", ")}):`,
  );
  for (const entry of invalidCategories) {
    console.error(`  - ${entry}`);
  }
}

if (disallowedLocalWorkerSuites.length > 0) {
  failed = true;
  console.error(
    'Supabase-era offline Miniflare suites cannot be excluded under "local-worker" in NON_OFFLINE_VERIFY_SCRIPTS (register them in DIST_CHECKS in scripts/run-verify.mjs instead):',
  );
  for (const name of disallowedLocalWorkerSuites) {
    console.error(`  - scripts/${name}`);
  }
}

if (failed) {
  process.exit(1);
}

console.log(
  `CI parity OK: ${new Set(expected).size} verify:ai-exam commands covered; ${diskVerifyScripts.size} scripts/verify-*.{ts,mjs} files accounted for (${registeredVerifyScripts.size} registered in ALL_VERIFY_CHECKS, ${excludedVerifyScripts.size} excluded in manifest).`,
);
