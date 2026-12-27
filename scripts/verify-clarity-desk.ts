import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cleanSourceLabel, sanitizeDisplaySnippet } from "../components/finals/Shared";

const root = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(root, relPath), "utf8");
}

function collectFiles(dirRel: string, extensions: Set<string>): string[] {
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
        results.push(full);
      }
    }
  };
  walk(path.join(root, dirRel));
  return results.sort();
}

// 1. cleanSourceLabel regression checks
assert.equal(cleanSourceLabel("Lecture 5 · p. 12 (#page=12)"), "Lecture 5 · p. 12");
assert.equal(cleanSourceLabel("Page 19 · #page=19"), "Page 19");
assert.equal(cleanSourceLabel("Topic · (#page=12)"), "Topic");
assert.equal(cleanSourceLabel("Lecture 5 (#page=12, extra)"), "Lecture 5 (extra)");
assert.equal(cleanSourceLabel("#page=19"), "");
assert.equal(cleanSourceLabel("Lecture 5 · p. 12"), "Lecture 5 · p. 12");
assert.equal(cleanSourceLabel("PHAR 7834 · Study Guide"), "PHAR 7834 · Study Guide");

// 2. sanitizeDisplaySnippet clinical/math symbol mappings
const symbolCases: [string, string][] = [
  ["\uF0E9", "↑"],
  ["\uF0E1", "↑"],
  ["\uF0AD", "↑"],
  ["\uF0DD", "↑"],
  ["\uF0EA", "↓"],
  ["\uF0E2", "↓"],
  ["\uF0AF", "↓"],
  ["\uF0DF", "↓"],
  ["\uF0E0", "→"],
  ["\uF0E8", "→"],
  ["\uF0DE", "⇒"],
  ["\uF0A7", "•"],
  ["\uF0B7", "•"],
  ["\uF0D8", "•"],
  ["\uF075", "•"],
  ["\uF076", "•"],
  ["\uF071", "•"],
  ["\uF07A", "•"],
  ["\uF062", "β"],
  ["\uF06C", "λ"],
  ["\uF044", "Δ"],
  ["\uF0A5", "∞"],
  ["\uF0F2", "∫"],
  ["\uF0A2", "′"],
  ["\uF02B", "+"],
  ["\uF02D", "-"],
  ["\uF03D", "="],
  ["\uF0B4", "×"],
  ["\uF0D7", "×"],
];

for (const [input, expected] of symbolCases) {
  assert.equal(
    sanitizeDisplaySnippet(input),
    expected,
    `Expected U+${input.codePointAt(0)?.toString(16).toUpperCase()} to map to ${expected}`,
  );
}

assert.equal(
  sanitizeDisplaySnippet("MU AGONISTS \uF0DD K+ CONDUCTANCE"),
  "MU AGONISTS ↑ K+ CONDUCTANCE",
);
assert.equal(
  sanitizeDisplaySnippet("\uF0DF CA2+ INFLUX & \uF062-receptor \uF0A5 \uF0F2dt"),
  "↓ CA2+ INFLUX & β-receptor ∞ ∫dt",
);
assert.equal(sanitizeDisplaySnippet("C \u25A1 C \u25A1 eP"), "C C eP");

// Run sanitizeDisplaySnippet over every page snippet in data/*.json
const puaOrTofu = /[\uE000-\uF8FF\uFFFD\u25A1]|[\u{F0000}-\u{10FFFF}]/u;
const dataFiles = fs
  .readdirSync(path.join(root, "data"))
  .filter((name) => name.endsWith(".json"))
  .sort();
assert.ok(dataFiles.length > 0, "Expected data/*.json files to exist");

let pagesChecked = 0;
for (const file of dataFiles) {
  const parsed = JSON.parse(readRepoFile(path.join("data", file))) as {
    pages?: Array<{ documentId?: string; page?: number; text?: string }>;
  };
  if (!Array.isArray(parsed.pages)) continue;
  for (const page of parsed.pages) {
    if (typeof page.text !== "string") continue;
    pagesChecked++;
    const sanitized = sanitizeDisplaySnippet(page.text);
    assert.equal(
      puaOrTofu.test(sanitized),
      false,
      `PUA, U+FFFD, or U+25A1 glyph remained in ${file} (${page.documentId ?? "?"} p.${page.page ?? "?"})`,
    );
  }
}
assert.ok(pagesChecked > 0, "Expected course pages across data/*.json");

// 3. Static Clarity Desk & Gate Invariants
const codeFiles = [
  ...collectFiles("app", new Set([".ts", ".tsx", ".css", ".svg"])),
  ...collectFiles("components", new Set([".ts", ".tsx", ".css"])),
];

const legacyFontRx = /georgia|times new roman/i;
const legacyHexRx = /#(?:7d2138|f7e9ed|f2a7ba|f4f6f4|eef2f0|1d2424|141918|93a49e|f4a2b8|9bd6b1|91d2ca|f0c77d)\b/i;
const globalTransitionResetRx =
  /\*\s*\{[^}]*transition-duration\s*:\s*(?:\.?0?1ms|0ms)\s*!important/i;
const dialogOpenTagRx = /<dialog\b[\s\S]*?>/g;

for (const filePath of codeFiles) {
  const rel = path.relative(root, filePath);
  const content = fs.readFileSync(filePath, "utf8");
  assert.equal(legacyFontRx.test(content), false, `Legacy serif font declaration found in ${rel}`);
  assert.equal(legacyHexRx.test(content), false, `Legacy burgundy/sage hex found in ${rel}`);
  assert.equal(
    globalTransitionResetRx.test(content),
    false,
    `Global * transition-duration reset found in ${rel}`,
  );
  if (rel.endsWith(".tsx")) {
    for (const tag of content.match(dialogOpenTagRx) ?? []) {
      assert.match(
        tag,
        /\bclosedby=(?:"any"|\{[^}]*"any"[^}]*\})/,
        `<dialog> missing closedby="any" in ${rel}`,
      );
    }
  }
}

// Check light-dark() values and @supports not parity in app/globals.css
const globalsCss = readRepoFile("app/globals.css");
const lightDarkTokens = new Set<string>();
for (const line of globalsCss.split("\n")) {
  const match = /^\s*(--[a-z0-9-]+):\s*light-dark\((.+)\);\s*$/.exec(line);
  if (!match) continue;
  const [, token, inner] = match;
  lightDarkTokens.add(token);
  assert.equal(
    /\b\d+(?:\.\d+)?px\b|0\s+1px|inset/i.test(inner),
    false,
    `Non-color value inside light-dark() for ${token}: ${inner}`,
  );
}
assert.ok(lightDarkTokens.size >= 36, "Expected all Clarity Desk light-dark() tokens in globals.css");

const supportsMatch = /@supports not \(color: light-dark\(#000, #fff\)\)\s*\{([\s\S]*?)\n  \}\n/.exec(
  globalsCss,
);
assert.ok(supportsMatch, "Expected @supports not (color: light-dark(#000, #fff)) block in globals.css");
const supportsBlocks = supportsMatch[1].match(/:root[^{]*\{[^}]+\}/g) ?? [];
assert.equal(supportsBlocks.length, 3, "Expected 3 fallback token blocks inside @supports not");

for (const [idx, block] of supportsBlocks.entries()) {
  const blockTokens = new Set(Array.from(block.matchAll(/(--[a-z0-9-]+):/g), (m) => m[1]));
  for (const token of lightDarkTokens) {
    assert.ok(blockTokens.has(token), `Missing ${token} in @supports not block ${idx}`);
  }
  for (const token of blockTokens) {
    assert.ok(lightDarkTokens.has(token), `Extra token ${token} in @supports not block ${idx}`);
  }
}

// CoursePage & CourseShell preserve focus-page and ask-course-page independently
const coursePage = readRepoFile("app/courses/[course]/page.tsx");
const courseShell = readRepoFile("components/finals/CourseShell.tsx");
assert.ok(
  coursePage.includes('className="course-page ask-course-page"') &&
    courseShell.includes('(inExamFocus ? " focus-page" : "")'),
  "CoursePage/CourseShell must apply focus-page and ask-course-page independently",
);

// Student-facing copy & placeholder invariants
const homePage = readRepoFile("app/page.tsx");
assert.equal(/\b(?:RAG|vector|embeddings?)\b/i.test(homePage), false, "Home page must not contain RAG/vector/embeddings jargon");

// /chat composer preserves ModelThinkingPicker, ComposerPlusMenu, and minimal context ring without loud % text
const chatComposer = readRepoFile("components/chat/ChatComposer.tsx");
assert.ok(chatComposer.includes("<ModelThinkingPicker"), "ChatComposer must render ModelThinkingPicker");
assert.ok(chatComposer.includes("<ComposerPlusMenu"), "ChatComposer must render ComposerPlusMenu");
const ringButtonMatch = /<button[^>]*className=\{"chat-context-ring "[^>]*>([\s\S]*?)<\/button>/.exec(chatComposer);
assert.ok(ringButtonMatch, "ChatComposer must render .chat-context-ring button");
assert.equal(/%/.test(ringButtonMatch[1]), false, ".chat-context-ring button must not render visible percentage text");

// ChatMessageList must not fall back to raw c.label
const chatMessageList = readRepoFile("components/chat/ChatMessageList.tsx");
assert.ok(
  chatMessageList.includes('cleanSourceLabel(c.label) || "Source"'),
  "ChatMessageList must fall back to \"Source\" instead of raw c.label",
);

// components/chat/chat.css must wrap .chat-shell button / .chat-dialog button base reset inside @layer reset
const chatCss = readRepoFile("components/chat/chat.css");
const layerResetRx = /@layer\s+reset\s*\{/g;
const resetBlocks: string[] = [];
let chatCssWithoutReset = "";
let cursor = 0;
for (const match of chatCss.matchAll(layerResetRx)) {
  const start = match.index ?? 0;
  if (start < cursor) continue;
  chatCssWithoutReset += chatCss.slice(cursor, start);
  let depth = 0;
  let end = start;
  for (let i = start; i < chatCss.length; i++) {
    const ch = chatCss[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.equal(depth, 0, "Unclosed @layer reset block in components/chat/chat.css");
  resetBlocks.push(chatCss.slice(start, end));
  cursor = end;
}
chatCssWithoutReset += chatCss.slice(cursor);
const resetCss = resetBlocks.join("\n");
assert.ok(resetBlocks.length > 0, "components/chat/chat.css must wrap button/input base resets in @layer reset");
assert.match(resetCss, /\.chat-shell\s+button\b/, "components/chat/chat.css @layer reset must include .chat-shell button");
assert.match(resetCss, /\.chat-dialog\s+button\b/, "components/chat/chat.css @layer reset must include .chat-dialog button");
assert.match(resetCss, /\bfont:\s*inherit\b/, "components/chat/chat.css @layer reset must set font: inherit");
assert.match(resetCss, /\bcursor:\s*pointer\b/, "components/chat/chat.css @layer reset must set cursor: pointer");
assert.equal(
  /\.chat-(?:shell|dialog)\s+button\b/.test(chatCssWithoutReset),
  false,
  "components/chat/chat.css must not place .chat-shell button / .chat-dialog button base resets outside @layer reset",
);

// Materials imports and calls sanitizeDisplaySnippet
const materialsSrc = readRepoFile("components/finals/Materials.tsx");
assert.match(materialsSrc, /\bimport\b[\s\S]*\bsanitizeDisplaySnippet\b/, "components/finals/Materials.tsx must import sanitizeDisplaySnippet");
assert.match(materialsSrc, /\bsanitizeDisplaySnippet\(/, "components/finals/Materials.tsx must call sanitizeDisplaySnippet");

// 4. Clarity Desk type scale tokens & Lora 500 weight invariants across all stylesheets
const allCssFiles = [
  ...collectFiles("app", new Set([".css"])),
  ...collectFiles("components", new Set([".css"])),
];
const allowedFontSizeTokens = new Set([
  "var(--type-display)",
  "var(--type-headline-lg)",
  "var(--type-headline-md)",
  "var(--type-headline-sm)",
  "var(--type-body-lg)",
  "var(--type-body-md)",
  "var(--type-body-sm)",
  "var(--type-label-lg)",
  "var(--type-label-md)",
  "var(--type-label-sm)",
  "var(--type-mono-code)",
  "var(--type-mono-timer)",
  "inherit",
]);
let checkedFontSizeDecls = 0;
for (const filePath of allCssFiles) {
  const rel = path.relative(root, filePath);
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i].matchAll(/font-size\s*:\s*([^;{}]+)/g)) {
      const value = match[1].trim();
      checkedFontSizeDecls++;
      if (rel === "app/globals.css" && value === "100%") continue;
      assert.ok(
        allowedFontSizeTokens.has(value),
        `Off-scale font-size "${value}" in ${rel}:${i + 1}; use a Clarity Desk --type-* token`,
      );
    }
  }
  for (const match of content.matchAll(/([^{}]+)\{([^{}]*--font-title[^{}]*)\}/g)) {
    const selector = match[1].trim();
    const body = match[2];
    const weightMatch = /font-weight\s*:\s*([^;]+)/.exec(body);
    assert.equal(
      weightMatch?.[1].trim(),
      "500",
      `Lora (--font-title) selector "${selector}" in ${rel} must explicitly use font-weight: 500`,
    );
  }
}
assert.ok(checkedFontSizeDecls > 0, "Expected font-size declarations across stylesheets");

console.log(
  `Clarity Desk regression checks passed (${pagesChecked} data pages verified, ${lightDarkTokens.size} CSS tokens paired, ${checkedFontSizeDecls} font-size declarations on scale).`,
);
