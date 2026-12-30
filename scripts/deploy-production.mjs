import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
export const DEFAULT_PRODUCTION_URL = "https://oucop-2029.app";

const WORKER_VERSION_ID_RE = /Worker Version ID:\s*([0-9a-fA-F-]+)/g;
const HEX_SHA_RE = /^[0-9a-fA-F]{7,40}$/;

export function printUsage() {
  console.log(`Usage: node scripts/deploy-production.mjs [options]

Local operator deployment workflow mirroring .github/workflows/production-deploy.yml (deploy-worker):
  1. Optional npm run verify:schema-parity (when DB credentials are present)
  2. npm run build
  3. npm run verify:dist
  4. npx wrangler versions upload --keep-vars
  5. npx wrangler versions deploy <version_id>@100% --yes
  6. npm run verify:production (including verify:worker-parity with commit & version parity)

Options:
  --dry-run                Build, verify dist/, and run wrangler deploy --dry-run without promoting
  --skip-schema-parity     Skip optional verify:schema-parity even if DB env vars are present
  --base-url=<url>         Production origin for verify:production (default: ${DEFAULT_PRODUCTION_URL})
  -h, --help               Show this help message

Environment:
  CLOUDFLARE_API_TOKEN     Cloudflare API token (or active wrangler login session)
  CLOUDFLARE_ACCOUNT_ID    Cloudflare account ID (optional if logged in / configured)
  DATABASE_URL             Optional Postgres URL for verify:schema-parity
  SUPABASE_DB_URL          Optional Supabase DB URL for verify:schema-parity
  SUPABASE_PROJECT_REF     Optional Supabase project ref (used for schema & auth URI parity)
  SUPABASE_DB_PASSWORD     Optional Supabase DB password for verify:schema-parity
  SUPABASE_ACCESS_TOKEN    Optional read-only Supabase Management API token for auth URI parity`);
}

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  let dryRun = false;
  let skipSchemaParity = false;
  let baseUrl = env?.BASE_URL?.trim() || DEFAULT_PRODUCTION_URL;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      return null;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--skip-schema-parity") {
      skipSchemaParity = true;
    } else if (arg.startsWith("--base-url=")) {
      const value = arg.slice("--base-url=".length).trim();
      if (!value) throw new Error("Missing value for --base-url.");
      baseUrl = value;
    } else if (arg === "--base-url") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --base-url.");
      }
      baseUrl = next.trim();
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    dryRun,
    skipSchemaParity,
    baseUrl: baseUrl.replace(/\/+$/, ""),
  };
}

export function hasSchemaParityCredentials(env = process.env) {
  if (env?.DATABASE_URL?.trim() || env?.SUPABASE_DB_URL?.trim()) {
    return true;
  }
  return Boolean(
    env?.SUPABASE_PROJECT_REF?.trim() && env?.SUPABASE_DB_PASSWORD?.trim(),
  );
}

export function extractWorkerVersionId(output) {
  if (typeof output !== "string" || !output) return null;
  let lastMatch = null;
  for (const match of output.matchAll(WORKER_VERSION_ID_RE)) {
    lastMatch = match[1];
  }
  return lastMatch;
}

export function resolveLocalShortSha(cwd = repoRoot) {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (HEX_SHA_RE.test(sha)) {
      return sha.slice(0, 7).toLowerCase();
    }
  } catch {
    // Git metadata unavailable.
  }
  return null;
}

function runInherited(command, args, { env = process.env, label } = {}) {
  console.log(`\n==> ${label ?? `${command} ${args.join(" ")}`}`);
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env,
    stdio: "inherit",
  });
  if (result.error) {
    throw new Error(`Failed to execute ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `Step "${label ?? command}" failed with exit code ${result.status ?? 1}.`,
    );
  }
}

function runCaptured(command, args, { env = process.env, label } = {}) {
  console.log(`\n==> ${label ?? `${command} ${args.join(" ")}`}`);
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    stdio: ["inherit", "pipe", "pipe"],
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) {
    throw new Error(`Failed to execute ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `Step "${label ?? command}" failed with exit code ${result.status ?? 1}.`,
    );
  }
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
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

  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const npxBin = process.platform === "win32" ? "npx.cmd" : "npx";
  const shortSha = resolveLocalShortSha(repoRoot);
  const deployEnv = {
    ...env,
    ...(shortSha ? { APP_VERSION: shortSha } : {}),
  };

  try {
    if (!options.skipSchemaParity && hasSchemaParityCredentials(deployEnv)) {
      runInherited(npmBin, ["run", "verify:schema-parity"], {
        env: deployEnv,
        label: "Verify live Supabase schema parity (read-only)",
      });
    } else if (!options.skipSchemaParity) {
      console.log(
        "\n==> Skipping optional verify:schema-parity (no DATABASE_URL / SUPABASE_DB_URL / SUPABASE_PROJECT_REF+SUPABASE_DB_PASSWORD configured).",
      );
    }

    runInherited(npmBin, ["run", "build"], {
      env: deployEnv,
      label: "Build application and Worker",
    });

    runInherited(npmBin, ["run", "verify:dist"], {
      env: deployEnv,
      label: "Verify build artifacts (dist/)",
    });

    if (options.dryRun) {
      runInherited(npxBin, ["wrangler", "deploy", "--dry-run"], {
        env: deployEnv,
        label: "Wrangler dry-run validation",
      });
      console.log(
        `\nDry-run deploy completed successfully (app version: ${shortSha ?? "unknown"}).`,
      );
      return 0;
    }

    const uploadOutput = runCaptured(
      npxBin,
      ["wrangler", "versions", "upload", "--keep-vars"],
      {
        env: deployEnv,
        label: "Upload Cloudflare Worker version (--keep-vars)",
      },
    );

    const versionId = extractWorkerVersionId(uploadOutput);
    if (!versionId) {
      throw new Error(
        "Could not extract Worker Version ID from wrangler versions upload output.",
      );
    }

    runInherited(
      npxBin,
      ["wrangler", "versions", "deploy", `${versionId}@100%`, "--yes"],
      {
        env: deployEnv,
        label: `Promote Cloudflare Worker Version ID ${versionId} to 100%`,
      },
    );

    const verifyEnv = {
      ...deployEnv,
      BASE_URL: options.baseUrl,
      ...(shortSha ? { EXPECTED_APP_VERSION: shortSha } : {}),
      EXPECTED_WORKER_VERSION: versionId,
    };

    runInherited(npmBin, ["run", "verify:production"], {
      env: verifyEnv,
      label: "Verify live production deployment (read-only)",
    });

    console.log(
      `\nProduction deploy and parity verification succeeded (app=${shortSha ?? "unknown"}, worker=${versionId}).`,
    );
    return 0;
  } catch (error) {
    console.error(`\nProduction deploy FAILED: ${error.message}`);
    return 1;
  }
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
