import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";

const root = new URL("../dist/server/", import.meta.url);
const limit = 3 * 1024 * 1024 - 300 * 1024; // retain 300 KiB for platform and release headroom
const modules = [];

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith(".js")) {
      const bytes = readFileSync(path);
      modules.push({ path: path.pathname, bytes: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length });
    }
  }
}

walk(root);
modules.sort((left, right) => right.gzip - left.gzip);
const total = modules.reduce((sum, module) => sum + module.gzip, 0);
assert.ok(modules.length, "Worker module inventory is empty");
assert.ok(total < limit, `Worker gzip total ${total} exceeds ${limit}`);
assert.ok(modules[0].gzip < limit, `${modules[0].path} gzip ${modules[0].gzip} exceeds ${limit}`);
console.log(`Worker gzip total: ${total} bytes; largest module: ${modules[0].gzip} bytes.`);
