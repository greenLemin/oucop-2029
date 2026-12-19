import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = resolve(root, "public/guided-ocr");
const core = resolve(root, "node_modules/tesseract.js-core");
const worker = resolve(root, "node_modules/tesseract.js/dist/worker.min.js");
const language = resolve(
  root,
  "node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
);
await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
await cp(worker, resolve(target, "worker.min.js"));
for (const name of ["tesseract-core-lstm.wasm.js"])
  await cp(resolve(core, name), resolve(target, name));
await cp(language, resolve(target, "eng.traineddata.gz"));
console.log("Prepared local English OCR assets in public/guided-ocr");
