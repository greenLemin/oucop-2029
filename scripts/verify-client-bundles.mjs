import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const distDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(repoRoot, "dist");
const clientDir = path.join(distDir, "client");
const serverDir = path.join(distDir, "server");
const assetsPath = path.join(serverDir, "vinext-client-assets.js");
const manifestPath = path.join(clientDir, ".vite/manifest.json");

assert.ok(existsSync(assetsPath), `Missing ${assetsPath}. Run "npm run build" first.`);
assert.ok(existsSync(manifestPath), `Missing ${manifestPath}. Run "npm run build" first.`);

const { default: assets } = await import(pathToFileURL(assetsPath).href);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

const sizeCache = new Map();
function fileSizes(relPath) {
  const normalized = relPath.replace(/^\//, "");
  if (sizeCache.has(normalized)) return sizeCache.get(normalized);
  const fullPath = path.join(clientDir, normalized);
  assert.ok(existsSync(fullPath), `Referenced client chunk does not exist: ${fullPath}`);
  const bytes = readFileSync(fullPath);
  const info = { raw: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
  sizeCache.set(normalized, info);
  return info;
}

function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(2)} KiB`;
}

const manifestByFile = new Map();
for (const [key, entry] of Object.entries(manifest)) {
  if (entry?.file) {
    manifestByFile.set("/" + entry.file, { key, ...entry });
  }
}

// 1. Locate the guest-store chunk
const guestStoreManifestEntry = manifest["lib/finals/guest-store.ts"];
assert.ok(
  guestStoreManifestEntry?.file,
  "Expected lib/finals/guest-store.ts to emit its own async chunk in dist/client/.vite/manifest.json",
);
const guestStoreFile = "/" + guestStoreManifestEntry.file;
const guestStoreSizes = fileSizes(guestStoreFile);

// 2. Locate client reference modules in vinext-client-assets.js
const bootstrapSet = new Set(assets.appBootstrapPreinitModules ?? []);
assert.ok(
  !bootstrapSet.has(guestStoreFile),
  `Bootstrap preinit modules must not statically preload guest-store (${guestStoreFile})`,
);

function findRefModule(predicate, label) {
  const found = (assets.appClientReferenceChunks?.modules ?? []).find((mod) => {
    const info = manifestByFile.get(mod.file);
    return predicate(mod, info);
  });
  assert.ok(found, `Could not locate client reference module for ${label} in vinext-client-assets.js`);
  return found;
}

const bookshelfMod = findRefModule((_, info) => info?.name === "Bookshelf", "Bookshelf");
const guestMergeMod = findRefModule((_, info) => info?.name === "GuestMerge", "GuestMerge");
const chatDeskMod = findRefModule((_, info) => info?.name === "ChatDesk", "ChatDesk");
const courseGroupMod = findRefModule((_, info) => {
  const dyn = new Set(info?.dynamicImports ?? []);
  return (
    dyn.has("components/finals/Materials.tsx") &&
    dyn.has("components/finals/Practice.tsx") &&
    dyn.has("components/finals/Review.tsx") &&
    dyn.has("components/finals/Exam.tsx") &&
    dyn.has("components/finals/GuestPractice.tsx")
  );
}, "CourseWorkspace/CourseShell client reference group");

// 3. Assert guest-store is absent from signed-in preload manifests
for (const [label, mod] of [
  ["Bookshelf", bookshelfMod],
  ["GuestMerge", guestMergeMod],
  ["ChatDesk", chatDeskMod],
  ["CourseWorkspace/CourseShell group", courseGroupMod],
]) {
  const staticFiles = new Set([mod.file, ...(mod.imports ?? [])]);
  assert.ok(
    !staticFiles.has(guestStoreFile),
    `${label} (${mod.file}) must not statically preload guest-store (${guestStoreFile})`,
  );
}

// 4. Assert each course view and GuestPractice emits its own distinct chunk
const viewKeys = [
  ["Materials", "components/finals/Materials.tsx"],
  ["Practice", "components/finals/Practice.tsx"],
  ["Review", "components/finals/Review.tsx"],
  ["Exam", "components/finals/Exam.tsx"],
  ["GuestPractice", "components/finals/GuestPractice.tsx"],
];
const viewFiles = new Map();
for (const [label, key] of viewKeys) {
  const entry = manifest[key];
  assert.ok(entry?.file, `Expected ${label} (${key}) to emit its own chunk in Vite manifest`);
  const file = "/" + entry.file;
  assert.notEqual(
    file,
    courseGroupMod.file,
    `${label} must not be merged into the CourseWorkspace client reference group (${courseGroupMod.file})`,
  );
  viewFiles.set(label, { key, file, entry });
}
assert.equal(
  new Set([...viewFiles.values()].map((v) => v.file)).size,
  viewKeys.length,
  "Materials, Practice, Review, Exam, and GuestPractice must each emit a distinct chunk",
);

// 5. Assert calculation-templates is dynamically imported by GuestPractice (not statically bundled)
const guestPracticeEntry = viewFiles.get("GuestPractice").entry;
const guestPracticeDynamic = guestPracticeEntry.dynamicImports ?? [];
assert.ok(
  guestPracticeDynamic.length > 0,
  "Expected GuestPractice to dynamically import calculation-templates",
);
const calcChunkKey =
  guestPracticeDynamic.find((key) => key === "lib/finals/calculation-templates.ts") ??
  guestPracticeDynamic.find((key) => {
    const entry = manifest[key];
    if (!entry?.file) return false;
    const text = readFileSync(path.join(clientDir, entry.file), "utf8");
    return /\[DecimalError\]/.test(text);
  });
assert.ok(
  calcChunkKey,
  "Expected GuestPractice dynamicImports to contain the calculation-templates / decimal.js chunk",
);
const calcChunkFile = "/" + manifest[calcChunkKey].file;
const calcChunkSizes = fileSizes(calcChunkFile);

const examEntry = viewFiles.get("Exam").entry;
const examCalcChunkKey = (examEntry.dynamicImports ?? []).find(
  (key) => key === "components/finals/ExamCalculator.tsx",
);
assert.ok(
  examCalcChunkKey && manifest[examCalcChunkKey]?.file,
  "Expected Exam to dynamically import components/finals/ExamCalculator.tsx",
);
const examCalcChunkFile = "/" + manifest[examCalcChunkKey].file;

// 5b. Assert StudyDesk emits its own async chunk dynamically imported by Review (not statically bundled by Exam, Review, or GuestPractice)
const studyDeskKey = "components/finals/StudyDesk.tsx";
const studyDeskEntry = manifest[studyDeskKey];
assert.ok(
  studyDeskEntry?.file,
  `Expected StudyDesk (${studyDeskKey}) to emit its own async chunk in dist/client/.vite/manifest.json`,
);
const studyDeskFile = "/" + studyDeskEntry.file;
const studyDeskSizes = fileSizes(studyDeskFile);
const studyDeskCssFiles = (studyDeskEntry.css ?? []).map((cssFile) => "/" + cssFile);
assert.ok(
  studyDeskCssFiles.length > 0,
  `Expected StudyDesk (${studyDeskKey}) to own its deferred CSS asset`,
);
const reviewEntry = viewFiles.get("Review").entry;
assert.ok(
  (reviewEntry.dynamicImports ?? []).includes(studyDeskKey),
  `Expected Review to dynamically import ${studyDeskKey}`,
);

// Helper: collect all transitive static JS imports for manifest keys (excluding app bootstrap modules)
function collectStaticClosure(manifestKeys, extraFiles = []) {
  const visitedKeys = new Set();
  const files = new Set(extraFiles);
  const queue = [...manifestKeys];
  while (queue.length > 0) {
    const key = queue.shift();
    if (visitedKeys.has(key)) continue;
    visitedKeys.add(key);
    const entry = manifest[key];
    if (!entry) continue;
    if (entry.file) files.add("/" + entry.file);
    for (const imp of entry.imports ?? []) queue.push(imp);
  }
  const nonBootstrap = [...files].filter((file) => !bootstrapSet.has(file));
  let raw = 0;
  let gzip = 0;
  for (const file of nonBootstrap) {
    const sz = fileSizes(file);
    raw += sz.raw;
    gzip += sz.gzip;
  }
  return { raw, gzip, files: nonBootstrap };
}

function refModuleClosure(mods, extraManifestKeys = []) {
  const files = new Set();
  for (const mod of mods) {
    files.add(mod.file);
    for (const imp of mod.imports ?? []) files.add(imp);
  }
  return collectStaticClosure(extraManifestKeys, [...files]);
}

// Baseline measurements (before lazy-loading & view splitting, non-bootstrap route JS)
const BASELINE = {
  homeSignedIn: { raw: 147.85 * 1024, gzip: 52.35 * 1024 }, // Bookshelf + GuestMerge + BLJi4HCL.js
  chatSignedIn: { raw: 224.98 * 1024, gzip: 77.87 * 1024 }, // ChatDesk + BLJi4HCL.js
  courseClosure: { raw: 327.35 * 1024, gzip: 104.35 * 1024 }, // CKxX2fIj.js + BLJi4HCL.js + static imports
  courseSpecBaselineRaw: 278.96 * 1024, // CKxX2fIj.js (202.88 KiB) + BLJi4HCL.js (76.08 KiB)
};

const homeSignedIn = refModuleClosure([bookshelfMod, guestMergeMod]);
const chatSignedIn = refModuleClosure([chatDeskMod]);
const courseMaterials = refModuleClosure([courseGroupMod], ["components/finals/Materials.tsx"]);
const coursePractice = refModuleClosure([courseGroupMod], ["components/finals/Practice.tsx"]);
const courseReview = refModuleClosure([courseGroupMod], ["components/finals/Review.tsx"]);
const courseAttempt = refModuleClosure([courseGroupMod], ["components/finals/Exam.tsx"]);
const courseGuest = refModuleClosure([courseGroupMod], ["components/finals/GuestPractice.tsx"]);

// 6. Assert >= 60% reduction for signed-in /courses/[course]?view=materials vs 278.96 KiB raw baseline
const materialsDropPct = (1 - courseMaterials.raw / BASELINE.courseSpecBaselineRaw) * 100;
assert.ok(
  materialsDropPct >= 60,
  `Signed-in ?view=materials initial JS (${formatKiB(courseMaterials.raw)}) dropped ${materialsDropPct.toFixed(1)}% vs 278.96 KiB baseline (expected >= 60%)`,
);

// 6b. Assert /courses/[course] (guest) lazy-loads sub-views and guest-store and stays under the raw JS cap
const GUEST_COURSE_RAW_CAP = 160 * 1024;
const guestLazyViewKeys = [
  ["Exam", "components/finals/Exam.tsx"],
  ["StudyDesk", "components/finals/StudyDesk.tsx"],
  ["QuickDrillsPanel", "components/finals/QuickDrillsPanel.tsx"],
  ["ReviewQueuePanel", "components/finals/ReviewQueuePanel.tsx"],
  ["GuestAIExams", "components/finals/GuestAIExams.tsx"],
  ["ObjectivesMatrix", "components/finals/ObjectivesMatrix.tsx"],
  ["ReviewHistory", "components/finals/ReviewHistory.tsx"],
];
assert.ok(
  guestPracticeDynamic.includes("lib/finals/guest-store.ts"),
  "Expected GuestPractice to dynamically import lib/finals/guest-store.ts",
);
assert.ok(
  !courseGuest.files.includes(guestStoreFile),
  `Guest course initial bundle unexpectedly statically imports guest-store (${guestStoreFile})`,
);
for (const [label, key] of guestLazyViewKeys) {
  const entry = manifest[key];
  assert.ok(
    entry?.file,
    `Expected lazy guest view ${label} (${key}) to emit its own chunk in dist/client/.vite/manifest.json`,
  );
  assert.ok(
    guestPracticeDynamic.includes(key),
    `Expected GuestPractice dynamicImports to include ${label} (${key})`,
  );
  const file = "/" + entry.file;
  assert.ok(
    !courseGuest.files.includes(file),
    `Guest course initial bundle unexpectedly statically imports ${label} (${file})`,
  );
}
assert.ok(
  courseGuest.raw <= GUEST_COURSE_RAW_CAP,
  `Guest course initial JS (${formatKiB(courseGuest.raw)}) exceeds ${formatKiB(GUEST_COURSE_RAW_CAP)} cap`,
);

// 7. Assert ChatMarkdown, QuizText, math plugins, and highlight plugins emit separate async chunks
//    and core ChatMarkdown / QuizText exclude KaTeX JS/CSS/fonts and highlight.js JS/CSS.
function collectStaticAssets(manifestKey) {
  const visited = new Set();
  const files = new Set();
  const css = new Set();
  const assetFiles = new Set();
  const dynamicImports = new Set();
  const queue = [manifestKey];
  while (queue.length > 0) {
    const key = queue.shift();
    if (visited.has(key)) continue;
    visited.add(key);
    const entry = manifest[key];
    if (!entry) continue;
    if (entry.file) files.add("/" + entry.file);
    for (const cssFile of entry.css ?? []) css.add("/" + cssFile);
    for (const assetFile of entry.assets ?? []) assetFiles.add("/" + assetFile);
    for (const dyn of entry.dynamicImports ?? []) dynamicImports.add(dyn);
    for (const imp of entry.imports ?? []) queue.push(imp);
  }
  const nonBootstrap = [...files].filter((file) => !bootstrapSet.has(file));
  let raw = 0;
  let gzip = 0;
  for (const file of nonBootstrap) {
    const sz = fileSizes(file);
    raw += sz.raw;
    gzip += sz.gzip;
  }
  return {
    raw,
    gzip,
    files: nonBootstrap,
    css: [...css],
    assets: [...assetFiles],
    dynamicImports: [...dynamicImports],
  };
}

const chatMarkdownKey = "components/chat/ChatMarkdown.tsx";
const quizTextKey = "components/chat/QuizText.tsx";
const mathPluginsKey = "components/chat/markdown-math-plugins.ts";
const highlightPluginsKey = "components/chat/markdown-highlight-plugins.ts";

for (const [label, key] of [
  ["ChatMarkdown", chatMarkdownKey],
  ["QuizText", quizTextKey],
  ["markdown-math-plugins", mathPluginsKey],
  ["markdown-highlight-plugins", highlightPluginsKey],
]) {
  assert.ok(
    manifest[key]?.file,
    `Expected ${label} (${key}) to emit its own async chunk in dist/client/.vite/manifest.json`,
  );
}

const markdownChunkFiles = [
  "/" + manifest[chatMarkdownKey].file,
  "/" + manifest[quizTextKey].file,
  "/" + manifest[mathPluginsKey].file,
  "/" + manifest[highlightPluginsKey].file,
];
assert.equal(
  new Set(markdownChunkFiles).size,
  4,
  "ChatMarkdown, QuizText, markdown-math-plugins, and markdown-highlight-plugins must each emit a distinct chunk",
);

const chatMarkdownClosure = collectStaticAssets(chatMarkdownKey);
const quizTextClosure = collectStaticAssets(quizTextKey);
const mathChunkSizes = fileSizes("/" + manifest[mathPluginsKey].file);
const highlightChunkSizes = fileSizes("/" + manifest[highlightPluginsKey].file);
const quizTextChunkSizes = fileSizes("/" + manifest[quizTextKey].file);

const FORBIDDEN_CORE_MARKDOWN_PATTERNS = [
  { name: "KaTeX", pattern: /KaTeX parse error|katex-mathml|rehype-katex/ },
  { name: "highlight.js", pattern: /highlightAuto|hljs-|rehype-highlight/ },
];
const FORBIDDEN_CORE_MARKDOWN_CSS = [
  { name: "katex.min.css", pattern: /\.katex(?:-display)?\b/ },
  { name: "highlight.js github.css", pattern: /\.hljs-doctag\b|\.hljs-formula\b/ },
];

for (const [label, closure] of [
  ["ChatMarkdown", chatMarkdownClosure],
  ["QuizText", quizTextClosure],
]) {
  for (const relFile of closure.files) {
    const text = readFileSync(path.join(clientDir, relFile.replace(/^\//, "")), "utf8");
    for (const forbidden of FORBIDDEN_CORE_MARKDOWN_PATTERNS) {
      assert.ok(
        !forbidden.pattern.test(text),
        `Core ${label} static chunk ${relFile} unexpectedly bundles ${forbidden.name}`,
      );
    }
  }
  for (const relCss of closure.css) {
    const cssText = readFileSync(path.join(clientDir, relCss.replace(/^\//, "")), "utf8");
    for (const forbidden of FORBIDDEN_CORE_MARKDOWN_CSS) {
      assert.ok(
        !forbidden.pattern.test(cssText),
        `Core ${label} static CSS ${relCss} unexpectedly bundles ${forbidden.name}`,
      );
    }
  }
  const katexFonts = closure.assets.filter((asset) => /KaTeX_/i.test(asset));
  assert.equal(
    katexFonts.length,
    0,
    `Core ${label} must not statically reference KaTeX font files (found ${katexFonts.length})`,
  );
}

assert.ok(
  chatMarkdownClosure.dynamicImports.includes(mathPluginsKey),
  "ChatMarkdown must dynamically import components/chat/markdown-math-plugins.ts",
);
assert.ok(
  chatMarkdownClosure.dynamicImports.includes(highlightPluginsKey),
  "ChatMarkdown must dynamically import components/chat/markdown-highlight-plugins.ts",
);
assert.ok(
  quizTextClosure.dynamicImports.includes(mathPluginsKey),
  "QuizText must dynamically import components/chat/markdown-math-plugins.ts",
);
assert.ok(
  (manifest[mathPluginsKey].css ?? []).length > 0,
  "markdown-math-plugins chunk must own katex.min.css",
);
assert.ok(
  (manifest[mathPluginsKey].assets ?? []).some((asset) => /KaTeX_/i.test(asset)),
  "markdown-math-plugins chunk must own the deferred KaTeX font assets",
);
assert.ok(
  (manifest[highlightPluginsKey].css ?? []).length > 0,
  "markdown-highlight-plugins chunk must own highlight.js github.css",
);

const HIGHLIGHT_PLUGINS_RAW_CAP = 70 * 1024;
const HIGHLIGHT_PLUGINS_GZIP_CAP = 22 * 1024;
assert.ok(
  highlightChunkSizes.raw <= HIGHLIGHT_PLUGINS_RAW_CAP,
  `markdown-highlight-plugins chunk raw ${formatKiB(highlightChunkSizes.raw)} exceeds ${formatKiB(HIGHLIGHT_PLUGINS_RAW_CAP)} cap (reintroduced lowlight/common?)`,
);
assert.ok(
  highlightChunkSizes.gzip <= HIGHLIGHT_PLUGINS_GZIP_CAP,
  `markdown-highlight-plugins chunk gzip ${formatKiB(highlightChunkSizes.gzip)} exceeds ${formatKiB(HIGHLIGHT_PLUGINS_GZIP_CAP)} cap (reintroduced lowlight/common?)`,
);
const highlightChunkText = readFileSync(
  path.join(clientDir, manifest[highlightPluginsKey].file),
  "utf8",
);
for (const excludedGrammar of ["arduino", "swift", "kotlin", "rust", "wasm"]) {
  assert.ok(
    !new RegExp(`\\b${excludedGrammar}\\b`, "i").test(highlightChunkText),
    `markdown-highlight-plugins chunk unexpectedly contains excluded grammar "${excludedGrammar}"`,
  );
}

const CHAT_MARKDOWN_BASELINE = {
  raw: 594.5 * 1024,
  gzip: 174.4 * 1024,
};
const CHAT_MARKDOWN_RAW_CAP = 240 * 1024;
const CHAT_MARKDOWN_GZIP_CAP = 75 * 1024;
const chatMarkdownDropPct = (1 - chatMarkdownClosure.raw / CHAT_MARKDOWN_BASELINE.raw) * 100;
assert.ok(
  chatMarkdownDropPct >= 65,
  `Core ChatMarkdown static closure (${formatKiB(chatMarkdownClosure.raw)}) dropped ${chatMarkdownDropPct.toFixed(1)}% vs 594.50 KiB baseline (expected >= 65%)`,
);
assert.ok(
  chatMarkdownClosure.raw <= CHAT_MARKDOWN_RAW_CAP,
  `Core ChatMarkdown static closure raw ${formatKiB(chatMarkdownClosure.raw)} exceeds ${formatKiB(CHAT_MARKDOWN_RAW_CAP)} cap`,
);
assert.ok(
  chatMarkdownClosure.gzip <= CHAT_MARKDOWN_GZIP_CAP,
  `Core ChatMarkdown static closure gzip ${formatKiB(chatMarkdownClosure.gzip)} exceeds ${formatKiB(CHAT_MARKDOWN_GZIP_CAP)} cap`,
);

// Ensure signed-in course views never pull guest-store, Practice/GuestPractice never statically bundle calculation-templates, Exam/Review/GuestPractice never statically bundle StudyDesk, and no signed-in or initial guest route bundles decimal.js
for (const [label, bundle] of [
  ["/", homeSignedIn],
  ["/chat", chatSignedIn],
  ["/courses/[course]?view=materials", courseMaterials],
  ["/courses/[course]?view=practice", coursePractice],
  ["/courses/[course]?view=review", courseReview],
  ["/courses/[course]?attempt=...", courseAttempt],
]) {
  assert.ok(
    !bundle.files.includes(guestStoreFile),
    `Signed-in ${label} unexpectedly includes guest-store (${guestStoreFile})`,
  );
  assert.ok(
    !bundle.files.includes(calcChunkFile),
    `Signed-in ${label} unexpectedly bundles calculation-templates (${calcChunkFile})`,
  );
  assert.ok(
    !bundle.files.includes(studyDeskFile),
    `Signed-in ${label} unexpectedly statically imports StudyDesk (${studyDeskFile})`,
  );
  for (const file of bundle.files) {
    const text = readFileSync(path.join(clientDir, file.replace(/^\//, "")), "utf8");
    assert.ok(
      !text.includes("[DecimalError]"),
      `Signed-in ${label} chunk ${file} unexpectedly bundles decimal.js ([DecimalError])`,
    );
  }
}
for (const [label, key] of [
  ["/courses/[course]?attempt=...", "components/finals/Exam.tsx"],
  ["/courses/[course]?view=review", "components/finals/Review.tsx"],
]) {
  const staticAssets = collectStaticAssets(key);
  assert.ok(
    !staticAssets.files.includes(studyDeskFile),
    `${label} static closure unexpectedly includes StudyDesk JS (${studyDeskFile})`,
  );
  for (const cssFile of studyDeskCssFiles) {
    assert.ok(
      !staticAssets.css.includes(cssFile),
      `${label} static CSS unexpectedly includes StudyDesk CSS (${cssFile})`,
    );
  }
}
assert.ok(
  !courseGuest.files.includes(studyDeskFile),
  `Guest course initial bundle unexpectedly statically imports StudyDesk (${studyDeskFile})`,
);
assert.ok(
  !courseGuest.files.includes(calcChunkFile),
  `Guest course initial bundle unexpectedly statically imports calculation-templates (${calcChunkFile})`,
);
const guestPracticeStaticAssets = collectStaticAssets("components/finals/GuestPractice.tsx");
for (const [label, key] of [
  ["Exam", "components/finals/Exam.tsx"],
  ["StudyDesk", "components/finals/StudyDesk.tsx"],
  ["QuickDrillsPanel", "components/finals/QuickDrillsPanel.tsx"],
  ["ReviewQueuePanel", "components/finals/ReviewQueuePanel.tsx"],
]) {
  const viewCss = (manifest[key]?.css ?? []).map((cssFile) => "/" + cssFile);
  for (const cssFile of viewCss) {
    assert.ok(
      !guestPracticeStaticAssets.css.includes(cssFile),
      `GuestPractice initial CSS unexpectedly statically bundles ${label} stylesheet (${cssFile})`,
    );
  }
}
for (const file of courseGuest.files) {
  const text = readFileSync(path.join(clientDir, file.replace(/^\//, "")), "utf8");
  assert.ok(
    !text.includes("[DecimalError]"),
    `Guest course initial chunk ${file} unexpectedly bundles decimal.js ([DecimalError])`,
  );
}
const deferredDecimalFiles = new Set([
  ...collectStaticClosure([calcChunkKey]).files,
  ...collectStaticClosure([examCalcChunkKey]).files,
]);
const clientChunksDir = path.join(clientDir, "_next/static/chunks");
for (const entry of readdirSync(clientChunksDir)) {
  if (!entry.endsWith(".js")) continue;
  const relFile = "/_next/static/chunks/" + entry;
  if (deferredDecimalFiles.has(relFile)) continue;
  const text = readFileSync(path.join(clientChunksDir, entry), "utf8");
  assert.ok(
    !text.includes("[DecimalError]"),
    `Client chunk ${relFile} unexpectedly bundles decimal.js ([DecimalError]); only deferred calculation-templates (${calcChunkFile}) or ExamCalculator (${examCalcChunkFile}) closures may bundle it`,
  );
}

console.log("Client bundle verification (non-bootstrap route JS):");
const rows = [
  ["/ (signed-in: Bookshelf + GuestMerge)", BASELINE.homeSignedIn, homeSignedIn],
  ["/chat (signed-in: ChatDesk)", BASELINE.chatSignedIn, chatSignedIn],
  ["ChatMarkdown (core static closure)", CHAT_MARKDOWN_BASELINE, chatMarkdownClosure],
  ["/courses/[course]?view=materials", BASELINE.courseClosure, courseMaterials],
  ["/courses/[course]?view=practice", BASELINE.courseClosure, coursePractice],
  ["/courses/[course]?view=review", BASELINE.courseClosure, courseReview],
  ["/courses/[course]?attempt=...", BASELINE.courseClosure, courseAttempt],
  ["/courses/[course] (guest)", BASELINE.courseClosure, courseGuest],
];

for (const [label, before, after] of rows) {
  const deltaPct = ((after.raw - before.raw) / before.raw) * 100;
  console.log(
    `  ${label.padEnd(38)} before: ${formatKiB(before.raw).padStart(10)} (${formatKiB(before.gzip).padStart(9)} gz)  ->  after: ${formatKiB(after.raw).padStart(10)} (${formatKiB(after.gzip).padStart(9)} gz)  [${deltaPct >= 0 ? "+" : ""}${deltaPct.toFixed(1)}% raw]`,
  );
}
console.log(
  `  Deferred chunks: StudyDesk=${formatKiB(studyDeskSizes.raw)} (${formatKiB(studyDeskSizes.gzip)} gz), guest-store=${formatKiB(guestStoreSizes.raw)} (${formatKiB(guestStoreSizes.gzip)} gz), calculation-templates=${formatKiB(calcChunkSizes.raw)} (${formatKiB(calcChunkSizes.gzip)} gz), QuizText=${formatKiB(quizTextChunkSizes.raw)} (${formatKiB(quizTextChunkSizes.gzip)} gz), math-plugins=${formatKiB(mathChunkSizes.raw)} (${formatKiB(mathChunkSizes.gzip)} gz), highlight-plugins=${formatKiB(highlightChunkSizes.raw)} (${formatKiB(highlightChunkSizes.gzip)} gz)`,
);
console.log("Client bundle preload and code-splitting invariants passed.");
