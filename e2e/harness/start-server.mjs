import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { E2E_LITELLM_API_KEY, startMockSupabaseServer } from "./mock-supabase.mjs";
import { buildMultiPageRangePdf } from "./pdf-fixtures.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const workerPort = Number(process.env.E2E_PORT || 4173);
const supabasePort = Number(process.env.E2E_SUPABASE_PORT || 4174);
const wranglerBin = path.join(repoRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const wranglerConfig = path.join(repoRoot, "dist", "server", "wrangler.json");

if (!existsSync(wranglerConfig)) {
  console.error(
    `Missing ${wranglerConfig}. Run "npm run build" before running E2E tests.`,
  );
  process.exit(1);
}

const tempDir = await mkdtemp(path.join(os.tmpdir(), "oucop-e2e-"));
const persistDir = path.join(tempDir, "wrangler-state");
const devVarsPath = path.join(tempDir, ".dev.vars");
let mockSupabase = null;
let wranglerProc = null;
let shuttingDown = false;

async function cleanup(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (wranglerProc && !wranglerProc.killed) {
    wranglerProc.kill("SIGTERM");
  }
  if (mockSupabase) {
    await mockSupabase.close().catch(() => {});
  }
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  process.exit(exitCode);
}

process.on("SIGINT", () => void cleanup(0));
process.on("SIGTERM", () => void cleanup(0));

// 1. Start deterministic offline mock Supabase HTTP server.
mockSupabase = await startMockSupabaseServer(supabasePort);
console.log(`[e2e-harness] Mock Supabase listening on ${mockSupabase.url}`);

// 2. Seed local R2 fixture for pharmacokinetics l2-slides (>700 KiB for 65,536-byte Range requests).
const pkData = JSON.parse(
  await readFile(path.join(repoRoot, "data", "pharmacokinetics.json"), "utf8"),
);
const fixtureDoc = pkData.documents.find((doc) => doc.id === "l2-slides");
if (!fixtureDoc) {
  throw new Error("Could not find l2-slides fixture document in data/pharmacokinetics.json");
}
const fixturePdfPath = path.join(tempDir, "l2-slides.pdf");
const pdfBytes = buildMultiPageRangePdf(fixtureDoc.bytes);
await writeFile(fixturePdfPath, pdfBytes);

const r2Key = `finals/pharmacokinetics/${fixtureDoc.id}/${fixtureDoc.sha256}.pdf`;
execFileSync(
  process.execPath,
  [
    wranglerBin,
    "r2",
    "object",
    "put",
    `course-pdfs/${r2Key}`,
    "--local",
    "--persist-to",
    persistDir,
    "--file",
    fixturePdfPath,
    "--content-type",
    "application/pdf",
  ],
  {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
  },
);
console.log(`[e2e-harness] Seeded local R2 object ${r2Key} (${pdfBytes.length} bytes)`);

// 3. Write local .dev.vars pointing the Worker to the mock Supabase server.
const devVars = [
  `SUPABASE_URL=${mockSupabase.url}`,
  `SUPABASE_PUBLISHABLE_KEY=e2e-mock-publishable-key`,
  `SUPABASE_SECRET_KEY=e2e-mock-secret-key`,
  `FINALS_PRIVATE_CHAT=true`,
  `OU_LITELLM_API_KEY=${E2E_LITELLM_API_KEY}`,
  `OU_LITELLM_BASE_URL=${mockSupabase.url}/mock-llm`,
  `FINALS_EMBEDDING_ENDPOINT=${mockSupabase.url}/mock-embed`,
  `FINALS_EMBEDDING_MODEL=mock-embed`,
  `FINALS_EMBEDDING_DIMENSIONS=8`,
  `FINALS_GUEST_SIGNING_KEY=e2e-guest-signing-key-0123456789abcdef0123456789abcdef`,
  `FINALS_RATE_LIMIT_KEY=e2e-rate-limit-key-0123456789abcdef0123456789abcdef`,
].join("\n");
await writeFile(devVarsPath, `${devVars}\n`, "utf8");

// 4. Start wrangler dev serving the built Worker, dist/client assets, and public/_headers.
wranglerProc = spawn(
  process.execPath,
  [
    wranglerBin,
    "dev",
    "--config",
    wranglerConfig,
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(workerPort),
    "--persist-to",
    persistDir,
    "--env-file",
    devVarsPath,
  ],
  {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
  },
);

wranglerProc.on("exit", (code) => {
  void cleanup(code ?? 1);
});
