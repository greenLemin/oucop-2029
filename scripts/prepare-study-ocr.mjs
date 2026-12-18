import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const currentFile = fileURLToPath(import.meta.url);
const root = resolve(dirname(currentFile), "..");
const target = resolve(root, "public/guided-ocr");
const core = resolve(root, "node_modules/tesseract.js-core");
const worker = resolve(root, "node_modules/tesseract.js/dist/worker.min.js");
const language = resolve(root, "node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz");

const CORE_LOADER_SHIM = Buffer.from(
  [
    "(function () {",
    "  var simd = false;",
    "  try {",
    "    simd =",
    '      typeof WebAssembly === "object" &&',
    '      typeof WebAssembly.validate === "function" &&',
    "      WebAssembly.validate(",
    "        new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])",
    "      );",
    "  } catch (_) {",
    "    simd = false;",
    "  }",
    "  var origin =",
    '    typeof self !== "undefined" && self.location && self.location.origin && self.location.origin !== "null"',
    "      ? self.location.origin",
    '      : "";',
    "  var file = simd",
    '    ? "tesseract-core-simd-lstm.wasm.js"',
    '    : "tesseract-core-lstm-fallback.wasm.js";',
    '  importScripts(origin + "/guided-ocr/" + file);',
    "})();",
    "",
  ].join("\n"),
  "utf8",
);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fileMatches(destPath, sourceBytes, sourceHash) {
  try {
    const info = await stat(destPath);
    if (!info.isFile() || info.size !== sourceBytes.length) return false;
    const existing = await readFile(destPath);
    return sha256(existing) === sourceHash;
  } catch {
    return false;
  }
}

async function syncAsset(name, sourceBytes) {
  const destPath = resolve(target, name);
  const sourceHash = sha256(sourceBytes);
  if (await fileMatches(destPath, sourceBytes, sourceHash)) return false;

  const tempPath = resolve(target, `.tmp.${name}.${process.pid}.${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(tempPath, sourceBytes);
    await rename(tempPath, destPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  return true;
}

export async function prepareStudyOcr() {
  await mkdir(target, { recursive: true });

  const fileSources = [
    { name: "worker.min.js", source: worker },
    { name: "eng.traineddata.gz", source: language },
    { name: "tesseract-core-simd-lstm.wasm.js", source: resolve(core, "tesseract-core-simd-lstm.wasm.js") },
    { name: "tesseract-core-lstm-fallback.wasm.js", source: resolve(core, "tesseract-core-lstm.wasm.js") },
  ];

  const expected = new Set([...fileSources.map((entry) => entry.name), "tesseract-core-lstm.wasm.js"]);
  let updated = 0;

  for (const { name, source } of fileSources) {
    const bytes = await readFile(source);
    if (await syncAsset(name, bytes)) updated += 1;
  }

  if (await syncAsset("tesseract-core-lstm.wasm.js", CORE_LOADER_SHIM)) {
    updated += 1;
  }

  let pruned = 0;
  for (const entry of await readdir(target)) {
    if (expected.has(entry) || entry.startsWith(".tmp.")) continue;
    await rm(resolve(target, entry), { recursive: true, force: true });
    pruned += 1;
  }

  if (updated > 0 || pruned > 0) {
    console.log(
      `Prepared local English OCR assets in public/guided-ocr (${updated} updated, ${pruned} pruned)`,
    );
  }
  return { updated, pruned };
}

if (process.argv[1] && resolve(process.argv[1]) === currentFile) {
  await prepareStudyOcr();
}
