import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const rootDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : fileURLToPath(new URL("../dist/server/", import.meta.url));
const limit = 2 * 1024 * 1024; // 2.0 MiB cap (retains >= 1,024 KiB headroom below Cloudflare's 3 MiB free-tier limit)
const TRACKED_EXTENSIONS = [".js", ".mjs", ".wasm"];
const ALLOWED_EXTENSIONS = new Set(TRACKED_EXTENSIONS);
const TOP_MODULE_COUNT = 5;
const CHAT_DESK_SSR_LIMIT = 45 * 1024; // 45 KiB gzip cap for SSR ChatDesk chunk
const CHAT_DESK_CLIENT_LIMIT = 60 * 1024; // 60 KiB gzip cap for initial client ChatDesk chunk
const FORBIDDEN_SSR_RENDERERS = [
  {
    name: "katex",
    pattern: /KaTeX parse error|katex-mathml|rehype-katex/,
  },
  {
    name: "highlight.js",
    pattern: /highlightAuto|hljs-|rehype-highlight/,
  },
  {
    name: "react-markdown",
    pattern: /remarkRehypeOptions|react-markdown/,
  },
  {
    name: "react-resizable-panels",
    pattern: /react-resizable-panels|data-separator|data-panel/,
  },
  {
    name: "fflate",
    pattern: /\bfflate\b|unexpected EOF|word\/document\.xml/,
  },
  {
    name: "DOMParser",
    pattern: /\bDOMParser\b/,
  },
];
const FORBIDDEN_SUPABASE_SUBCLIENTS = [
  {
    name: "@supabase/realtime-js",
    pattern: /\bphx_join\b/,
  },
  {
    name: "@supabase/storage-js",
    pattern:
      /\b(?:StorageApiError|StorageUnknownError|StorageVectorsApiError|StorageVectorsUnknownError|StorageError)\b/,
  },
  {
    name: "@supabase/functions-js",
    pattern:
      /\b(?:FunctionsHttpError|FunctionsRelayError|FunctionsFetchError|FunctionsError)\b/,
  },
];
const FORBIDDEN_CLIENT_CSS = [
  {
    name: "katex CSS",
    pattern: /\.katex(?:-display)?\b/,
  },
  {
    name: "highlight.js CSS",
    pattern: /\.hljs-doctag\b|\.hljs-formula\b/,
  },
];
const modules = [];

function formatKiB(bytes) {
  return (bytes / 1024).toFixed(2);
}

function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath);
    } else {
      const extension = path.extname(entry.name).toLowerCase();
      if (ALLOWED_EXTENSIONS.has(extension)) {
        const bytes = readFileSync(fullPath);
        const relativePath = path.relative(rootDir, fullPath).split(path.sep).join("/");
        modules.push({
          path: relativePath,
          extension,
          bytes: bytes.length,
          gzip: gzipSync(bytes, { level: 9 }).length,
          text: extension === ".js" || extension === ".mjs" ? bytes.toString("utf8") : "",
        });
      }
    }
  }
}

assert.ok(
  existsSync(rootDir),
  `Worker build output directory not found: ${rootDir}. Run "npm run build" first.`,
);

walk(rootDir);
modules.sort((left, right) => right.gzip - left.gzip);
assert.ok(modules.length > 0, `Worker module inventory is empty in ${rootDir}`);

const total = modules.reduce((sum, mod) => sum + mod.gzip, 0);
const headroom = limit - total;

console.log(
  `Worker gzip total: ${total} B (${formatKiB(total)} KiB) / ${limit} B (${formatKiB(limit)} KiB cap); headroom: ${formatKiB(headroom)} KiB.`,
);
console.log("Per-extension gzip breakdown:");
for (const extension of TRACKED_EXTENSIONS) {
  const matching = modules.filter((mod) => mod.extension === extension);
  const subtotal = matching.reduce((sum, mod) => sum + mod.gzip, 0);
  if (matching.length === 0) {
    console.log(`  ${extension}: 0 files (0 B)`);
  } else {
    const label = matching.length === 1 ? "file" : "files";
    console.log(`  ${extension}: ${matching.length} ${label} (${subtotal} B / ${formatKiB(subtotal)} KiB gzip)`);
  }
}

const topModules = modules.slice(0, TOP_MODULE_COUNT);
console.log(`Top ${topModules.length} largest modules (gzip):`);
for (const [index, mod] of topModules.entries()) {
  console.log(
    `  ${index + 1}. ${mod.path} — ${mod.gzip} B (${formatKiB(mod.gzip)} KiB gzip, ${mod.bytes} B raw)`,
  );
}

assert.ok(
  total < limit,
  `Worker gzip total ${total} B (${formatKiB(total)} KiB) exceeds ${limit} B (${formatKiB(limit)} KiB) cap (remaining headroom: ${formatKiB(headroom)} KiB)`,
);
assert.ok(
  modules[0].gzip < limit,
  `${modules[0].path} gzip ${modules[0].gzip} B (${formatKiB(modules[0].gzip)} KiB) exceeds ${limit} B (${formatKiB(limit)} KiB) cap (remaining headroom: ${formatKiB(limit - modules[0].gzip)} KiB)`,
);

for (const mod of modules) {
  if (!mod.text) continue;
  for (const renderer of FORBIDDEN_SSR_RENDERERS) {
    assert.ok(
      !renderer.pattern.test(mod.text),
      `Worker module ${mod.path} unexpectedly bundles client-only renderer "${renderer.name}"`,
    );
  }
  for (const subclient of FORBIDDEN_SUPABASE_SUBCLIENTS) {
    assert.ok(
      !subclient.pattern.test(mod.text),
      `Worker module ${mod.path} unexpectedly bundles unused Supabase sub-client "${subclient.name}"`,
    );
  }
  if (mod.path.startsWith("ssr/") || /^_next\/static\/(?:catalog|answers)-.*\.(?:js|mjs)$/.test(mod.path)) {
    assert.ok(
      !/\[DecimalError\]/.test(mod.text),
      `Worker module ${mod.path} unexpectedly bundles decimal.js ([DecimalError])`,
    );
  }
  if (/^ssr\/.*ChatDesk.*\.(?:js|mjs)$/i.test(mod.path)) {
    assert.ok(
      mod.gzip <= CHAT_DESK_SSR_LIMIT,
      `${mod.path} gzip ${mod.gzip} B (${formatKiB(mod.gzip)} KiB) exceeds ${CHAT_DESK_SSR_LIMIT} B (${formatKiB(CHAT_DESK_SSR_LIMIT)} KiB) ChatDesk SSR cap`,
    );
  }
}

const clientDir = path.resolve(rootDir, "../client");
const clientChunksDir = path.join(clientDir, "_next/static/chunks");
const clientCssDir = path.join(clientDir, "_next/static/css");
const clientManifestPath = path.join(clientDir, ".vite/manifest.json");
if (existsSync(clientChunksDir)) {
  const chunkEntries = readdirSync(clientChunksDir);
  const manifestEntries = existsSync(clientManifestPath)
    ? Object.values(JSON.parse(readFileSync(clientManifestPath, "utf8")))
    : [];

  const chatDeskManifestEntries = manifestEntries.filter(
    (entry) => entry?.name === "ChatDesk" && typeof entry.file === "string",
  );
  const chatMarkdownManifestEntries = manifestEntries.filter(
    (entry) => entry?.name === "ChatMarkdown" && typeof entry.file === "string",
  );

  const chatDeskChunks =
    chatDeskManifestEntries.length > 0
      ? chatDeskManifestEntries.map((entry) => entry.file)
      : chunkEntries
          .filter((name) => /^ChatDesk-.*\.(?:js|mjs)$/i.test(name))
          .map((name) => path.posix.join("_next/static/chunks", name));
  const chatMarkdownChunks =
    chatMarkdownManifestEntries.length > 0
      ? chatMarkdownManifestEntries.map((entry) => entry.file)
      : chunkEntries
          .filter((name) => /^ChatMarkdown-.*\.(?:js|mjs)$/i.test(name))
          .map((name) => path.posix.join("_next/static/chunks", name));

  assert.ok(
    chatDeskChunks.length > 0,
    `Expected a ChatDesk client chunk in ${clientChunksDir}`,
  );
  assert.ok(
    chatMarkdownChunks.length > 0,
    `Expected a deferred async ChatMarkdown client chunk in ${clientChunksDir}`,
  );

  for (const relPath of chatDeskChunks) {
    const bytes = readFileSync(path.join(clientDir, relPath));
    const gzip = gzipSync(bytes, { level: 9 }).length;
    const text = bytes.toString("utf8");
    console.log(
      `Client initial ChatDesk chunk: ${relPath} — ${gzip} B (${formatKiB(gzip)} KiB gzip, ${bytes.length} B raw)`,
    );
    assert.ok(
      gzip <= CHAT_DESK_CLIENT_LIMIT,
      `Client ${relPath} gzip ${gzip} B (${formatKiB(gzip)} KiB) exceeds ${CHAT_DESK_CLIENT_LIMIT} B (${formatKiB(CHAT_DESK_CLIENT_LIMIT)} KiB) initial ChatDesk client cap`,
    );
    for (const renderer of FORBIDDEN_SSR_RENDERERS) {
      assert.ok(
        !renderer.pattern.test(text),
        `Client initial chunk ${relPath} unexpectedly bundles deferred renderer "${renderer.name}"`,
      );
    }
  }

  for (const relPath of chatMarkdownChunks) {
    const bytes = readFileSync(path.join(clientDir, relPath));
    const gzip = gzipSync(bytes, { level: 9 }).length;
    console.log(
      `Client deferred ChatMarkdown chunk: ${relPath} — ${gzip} B (${formatKiB(gzip)} KiB gzip, ${bytes.length} B raw)`,
    );
  }

  const chatDeskCssFiles =
    chatDeskManifestEntries.length > 0
      ? [...new Set(chatDeskManifestEntries.flatMap((entry) => entry.css ?? []))]
      : existsSync(clientCssDir)
        ? readdirSync(clientCssDir)
            .filter((name) => /^ChatDesk\..*\.css$/i.test(name))
            .map((name) => path.posix.join("_next/static/css", name))
        : [];

  for (const relPath of chatDeskCssFiles) {
    const bytes = readFileSync(path.join(clientDir, relPath));
    const gzip = gzipSync(bytes, { level: 9 }).length;
    const text = bytes.toString("utf8");
    console.log(
      `Client initial ChatDesk CSS: ${relPath} — ${gzip} B (${formatKiB(gzip)} KiB gzip, ${bytes.length} B raw)`,
    );
    for (const forbidden of FORBIDDEN_CLIENT_CSS) {
      assert.ok(
        !forbidden.pattern.test(text),
        `Client initial stylesheet ${relPath} unexpectedly bundles deferred "${forbidden.name}"`,
      );
    }
  }
}
