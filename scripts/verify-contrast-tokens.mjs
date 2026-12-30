import fs from "node:fs";
import path from "node:path";

const root = process.cwd();

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(root, relPath), "utf8");
}

function collectFilesByExt(dirRel, extensions) {
  const results = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
        results.push(full);
      }
    }
  };
  walk(path.join(root, dirRel));
  return results.sort();
}

function collectCssFiles(dirRel) {
  return collectFilesByExt(dirRel, [".css"]);
}

function parseHexColor(hex) {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (clean.length === 6) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  throw new Error(`Unsupported hex color: ${hex}`);
}

function relativeLuminance(hex) {
  const [r, g, b] = parseHexColor(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseDesignMdTokens(markdown) {
  const yamlMatch = /## Colors[\s\S]*?```yaml\n([\s\S]*?)```/.exec(markdown);
  if (!yamlMatch) {
    throw new Error("Could not find Colors YAML block in DESIGN.md");
  }
  const tokens = { light: {}, dark: {} };
  let section = null;
  for (const rawLine of yamlMatch[1].split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (/^\s{2}light:\s*$/.test(line)) {
      section = "light";
      continue;
    }
    if (/^\s{2}dark:\s*$/.test(line)) {
      section = "dark";
      continue;
    }
    if (/^\s{2}[a-z0-9-]+:/.test(line)) {
      section = null;
      continue;
    }
    if (section) {
      const m = /^\s{4}([a-z0-9-]+):\s*"(#[0-9a-fA-F]{6})"\s*$/.exec(line);
      if (m) {
        tokens[section][m[1]] = m[2].toUpperCase();
      }
    }
  }
  return tokens;
}

function parseGlobalsTokens(css) {
  const light = {};
  const dark = {};
  const rx = /^\s*(--[a-z0-9-]+):\s*light-dark\((#[0-9a-fA-F]{3,6}),\s*(#[0-9a-fA-F]{3,6})\);\s*$/gm;
  for (const m of css.matchAll(rx)) {
    light[m[1]] = m[2].toUpperCase();
    dark[m[1]] = m[3].toUpperCase();
  }
  return { light, dark };
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

function stripJsComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
}

function collectRuntimeCssVars() {
  const allowed = new Set(["--font-sans", "--font-title", "--font-mono"]);
  const sourceFiles = [
    ...collectFilesByExt("app", [".ts", ".tsx"]),
    ...collectFilesByExt("components", [".ts", ".tsx"]),
  ];
  const setPropRx = /setProperty\(\s*["'](--[a-zA-Z0-9-]+)["']/g;
  const objKeyRx = /["'](--[a-zA-Z0-9-]+)["']\s*:/g;
  const varOptionRx = /\bvariable\s*:\s*["'](--[a-zA-Z0-9-]+)["']/g;
  for (const filePath of sourceFiles) {
    const cleaned = stripJsComments(fs.readFileSync(filePath, "utf8"));
    for (const rx of [setPropRx, objKeyRx, varOptionRx]) {
      for (const m of cleaned.matchAll(rx)) {
        allowed.add(m[1]);
      }
    }
  }
  return allowed;
}

function splitTopLevelCommas(input) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseVarCalls(value) {
  const calls = [];
  const rx = /\bvar\(/g;
  let match;
  while ((match = rx.exec(value)) !== null) {
    const start = match.index + 4;
    let depth = 1;
    let i = start;
    while (i < value.length && depth > 0) {
      if (value[i] === "(") depth++;
      else if (value[i] === ")") depth--;
      i++;
    }
    if (depth !== 0) continue;
    const inner = value.slice(start, i - 1).trim();
    // Split on first top-level comma
    let commaIdx = -1;
    let innerDepth = 0;
    for (let j = 0; j < inner.length; j++) {
      if (inner[j] === "(") innerDepth++;
      else if (inner[j] === ")" && innerDepth > 0) innerDepth--;
      else if (inner[j] === "," && innerDepth === 0) {
        commaIdx = j;
        break;
      }
    }
    const name = (commaIdx >= 0 ? inner.slice(0, commaIdx) : inner).trim();
    const fallback = commaIdx >= 0 ? inner.slice(commaIdx + 1).trim() : null;
    if (/^--[a-zA-Z0-9-]+$/.test(name)) {
      calls.push({ name, fallback, full: value.slice(match.index, i) });
    }
  }
  return calls;
}

function stripVarCalls(value) {
  let out = "";
  let i = 0;
  while (i < value.length) {
    if (value.slice(i, i + 4) === "var(" && (i === 0 || !/[a-zA-Z0-9_-]/.test(value[i - 1]))) {
      let depth = 1;
      i += 4;
      while (i < value.length && depth > 0) {
        if (value[i] === "(") depth++;
        else if (value[i] === ")") depth--;
        i++;
      }
      out += " ";
    } else {
      out += value[i];
      i++;
    }
  }
  return out;
}

function parseCssDeclarations(css) {
  const cleaned = stripCssComments(css);
  const declarations = [];
  let line = 1;
  let tokenStartLine = 1;
  let buf = "";
  let parenDepth = 0;
  let inString = null;

  const flushDecl = () => {
    const raw = buf.trim();
    buf = "";
    if (!raw) return;
    const colonIdx = raw.indexOf(":");
    if (colonIdx <= 0) return;
    const prop = raw.slice(0, colonIdx).trim();
    const value = raw.slice(colonIdx + 1).trim();
    if (!prop || !value) return;
    // Ignore selectors/at-rules accidentally captured without '{'
    if (prop.startsWith("@") || /[\s>+~[\]()]/.test(prop)) return;
    if (!/^--[a-zA-Z0-9-]+$|^-?[a-z][a-z0-9-]*$/i.test(prop)) return;
    declarations.push({
      prop: prop.startsWith("--") ? prop : prop.toLowerCase(),
      value: value.replace(/\s*!important\s*$/i, "").trim(),
      line: tokenStartLine,
    });
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "\n") {
      line++;
    }
    if (inString) {
      buf += ch;
      if (ch === "\\" && i + 1 < cleaned.length) {
        buf += cleaned[++i];
        if (cleaned[i] === "\n") line++;
      } else if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (!buf.trim()) tokenStartLine = line;
      inString = ch;
      buf += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      buf += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      buf += ch;
      continue;
    }
    if (parenDepth === 0 && ch === "{") {
      buf = "";
      tokenStartLine = line;
      continue;
    }
    if (parenDepth === 0 && (ch === ";" || ch === "}")) {
      flushDecl();
      tokenStartLine = line;
      continue;
    }
    if (!buf.trim() && /\S/.test(ch)) {
      tokenStartLine = line;
    }
    buf += ch;
  }
  return declarations;
}

function parseDesignMdMotionTokens(markdown) {
  const yamlMatch = /## Motion & Micro-interaction[\s\S]*?```yaml\n([\s\S]*?)```/.exec(markdown);
  if (!yamlMatch) {
    throw new Error("Could not find Motion & Micro-interaction YAML block in DESIGN.md");
  }
  const tokens = {};
  let current = null;
  for (const rawLine of yamlMatch[1].split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    const keyMatch = /^\s{2}([a-z0-9-]+):\s*$/.exec(line);
    if (keyMatch) {
      current = keyMatch[1];
      tokens[current] = {};
      continue;
    }
    if (current) {
      const propMatch = /^\s{4}(duration|delay|timingFunction):\s*(.+?)\s*$/.exec(line);
      if (propMatch) {
        tokens[current][propMatch[1]] = propMatch[2].replace(/^["']|["']$/g, "");
      }
    }
  }
  return tokens;
}

function checkCssTokenIntegrity(designMd, errors) {
  const cssFiles = [path.join(root, "app/globals.css"), ...collectCssFiles("components")];
  const runtimeVars = collectRuntimeCssVars();
  const parsedByFile = cssFiles.map((filePath) => ({
    filePath,
    rel: path.relative(root, filePath),
    decls: parseCssDeclarations(fs.readFileSync(filePath, "utf8")),
  }));

  // 1. Collect all custom property definitions and dependency graph
  const definedProps = new Map();
  const deps = new Map();
  for (const { rel, decls } of parsedByFile) {
    for (const decl of decls) {
      if (!decl.prop.startsWith("--")) continue;
      if (!definedProps.has(decl.prop)) {
        definedProps.set(decl.prop, []);
      }
      definedProps.get(decl.prop).push({ rel, line: decl.line, value: decl.value });

      if (!deps.has(decl.prop)) {
        deps.set(decl.prop, new Map());
      }
      for (const call of parseVarCalls(decl.value)) {
        if (!deps.get(decl.prop).has(call.name)) {
          deps.get(decl.prop).set(call.name, `${rel}:${decl.line}`);
        }
      }
    }
  }

  // 2. Detect cyclic custom properties (self-references and multi-hop cycles)
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const reportedCycles = new Set();
  const visit = (node, stack) => {
    state.set(node, 1);
    const edges = deps.get(node);
    if (edges) {
      for (const [next, loc] of edges.entries()) {
        if (state.get(next) === 1) {
          const cycleStart = stack.indexOf(next);
          const cyclePath = [...stack.slice(cycleStart), next].join(" -> ");
          if (!reportedCycles.has(cyclePath)) {
            reportedCycles.add(cyclePath);
            errors.push(`${loc} defines cyclic CSS custom property: ${cyclePath}`);
          }
        } else if (!state.get(next) && deps.has(next)) {
          visit(next, [...stack, next]);
        }
      }
    }
    state.set(node, 2);
  };
  for (const prop of deps.keys()) {
    if (!state.get(prop)) {
      visit(prop, [prop]);
    }
  }

  // 3. Validate DESIGN.md motion token parity against app/globals.css
  const designMotion = parseDesignMdMotionTokens(designMd);
  const globalsDecls = parsedByFile[0].decls;
  const globalsMotionMap = new Map();
  for (const decl of globalsDecls) {
    if (decl.prop.startsWith("--motion-") && !globalsMotionMap.has(decl.prop)) {
      globalsMotionMap.set(decl.prop, decl);
    }
  }
  for (const [key, spec] of Object.entries(designMotion)) {
    if (!spec.duration || !spec.timingFunction) continue;
    const cssVar = `--motion-${key}`;
    const expected = `${spec.duration} ${spec.timingFunction}`.replace(/\s+/g, " ");
    const actualDecl = globalsMotionMap.get(cssVar);
    if (!actualDecl) {
      errors.push(`app/globals.css missing motion token ${cssVar} (expected "${expected}" from DESIGN.md)`);
    } else {
      const normalized = actualDecl.value.replace(/\s+/g, " ");
      if (normalized !== expected) {
        errors.push(
          `app/globals.css:${actualDecl.line} motion token drift for ${cssVar}: expected "${expected}" from DESIGN.md, got "${normalized}"`,
        );
      }
    }
  }

  // 4. Validate var() references, percentage radii, hardcoded shadows, and raw animation durations
  const cssWideKeywords = new Set([
    "none",
    "inherit",
    "initial",
    "unset",
    "revert",
    "revert-layer",
  ]);
  const shadowTokenLayerRx = /^var\(\s*--shadow(?:-[a-z0-9-]+)?\s*\)$/i;
  const ringShadowLayerRx =
    /^(?:inset\s+)?0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+\d+(?:\.\d+)?(?:px|rem)\s+var\(\s*--[a-z0-9-]+\s*\)$/i;
  const rawTimeRx = /(?<![\w-])\d+(?:\.\d+)?m?s(?![\w-])/i;

  for (const { rel, decls } of parsedByFile) {
    for (const decl of decls) {
      // Check var() references
      for (const call of parseVarCalls(decl.value)) {
        if (call.fallback !== null) {
          // Reject self-referencing fallback var(--x, ...var(--x)...)
          const fallbackCalls = parseVarCalls(call.fallback);
          if (fallbackCalls.some((fc) => fc.name === call.name)) {
            errors.push(`${rel}:${decl.line} contains self-referencing fallback in "${call.full}"`);
          }
          // Reject off-spec fallbacks on canonical --motion-* tokens
          if (call.name.startsWith("--motion-")) {
            errors.push(
              `${rel}:${decl.line} uses fallback on canonical motion token in "${call.full}" (use var(${call.name}))`,
            );
          }
        }
        const isKnown = definedProps.has(call.name) || runtimeVars.has(call.name);
        if (!isKnown && (call.fallback === null || call.fallback === "")) {
          errors.push(
            `${rel}:${decl.line} references undefined CSS custom property "${call.name}" without a fallback`,
          );
        }
      }

      // Check percentage border-radius
      if (/^border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/.test(decl.prop)) {
        if (/\d+(?:\.\d+)?%/.test(decl.value)) {
          errors.push(
            `${rel}:${decl.line} uses percentage border-radius "${decl.prop}: ${decl.value}" (use canonical --radius-* tokens)`,
          );
        }
      }

      // Check hardcoded box-shadow (excluding token-based focus & border rings)
      if (decl.prop === "box-shadow" && !cssWideKeywords.has(decl.value.toLowerCase())) {
        const layers = splitTopLevelCommas(decl.value);
        const invalidLayer = layers.find(
          (layer) => !shadowTokenLayerRx.test(layer) && !ringShadowLayerRx.test(layer),
        );
        if (invalidLayer) {
          errors.push(
            `${rel}:${decl.line} uses hardcoded box-shadow "${decl.value}" (use --shadow-card, --shadow-control, --shadow-float, or token-based focus/border rings)`,
          );
        }
      }

      // Check raw animation durations
      if (
        (decl.prop === "animation" || decl.prop === "animation-duration") &&
        !cssWideKeywords.has(decl.value.toLowerCase())
      ) {
        const withoutVars = stripVarCalls(decl.value);
        if (rawTimeRx.test(withoutVars)) {
          errors.push(
            `${rel}:${decl.line} uses raw animation duration in "${decl.prop}: ${decl.value}" (use canonical --motion-* tokens)`,
          );
        }
      }
    }
  }

  return cssFiles.length;
}

function checkComponentCssLiterals(errors) {
  const componentCssFiles = collectCssFiles("components");
  const rawHexRx = /#[0-9a-fA-F]{3,8}\b/;
  const literalKeywordRx = /(?<![-\w])(?:white|black)(?![-\w])/i;
  const rgbHslRx = /\b(?:rgba?|hsla?)\s*\(/i;

  for (const filePath of componentCssFiles) {
    const rel = path.relative(root, filePath);
    const cleaned = stripCssComments(fs.readFileSync(filePath, "utf8"));
    const lines = cleaned.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Split inline minified rules by ';' to inspect each declaration independently.
      const decls = line.split(";");
      for (const rawDecl of decls) {
        const decl = rawDecl.trim();
        if (!decl) continue;
        // Extract property:value pair (ignoring selector prefix before '{').
        const braceIdx = decl.lastIndexOf("{");
        const propPart = braceIdx >= 0 ? decl.slice(braceIdx + 1).trim() : decl;
        const colonIdx = propPart.indexOf(":");
        if (colonIdx < 0) continue;
        const prop = propPart.slice(0, colonIdx).trim().toLowerCase();
        const value = propPart.slice(colonIdx + 1).trim();
        if (!value || prop === "box-shadow" || prop === "text-shadow" || prop === "filter") {
          continue;
        }
        if (rawHexRx.test(value)) {
          errors.push(`${rel}:${i + 1} contains raw hex color in "${prop}: ${value}"`);
        }
        if (literalKeywordRx.test(value)) {
          errors.push(`${rel}:${i + 1} contains unthemed literal color keyword in "${prop}: ${value}"`);
        }
        if (rgbHslRx.test(value)) {
          errors.push(`${rel}:${i + 1} contains raw rgb()/hsl() color literal in "${prop}: ${value}"`);
        }
      }
    }
  }
  return componentCssFiles.length;
}

function parseLoadedFontWeights(layoutSource) {
  const cleaned = layoutSource
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, "");
  const weights = new Set();
  const weightPropRx = /\bweight\s*:\s*(?:\[([^\]]+)\]|["'](\d+)["'])/g;
  for (const match of cleaned.matchAll(weightPropRx)) {
    if (match[1]) {
      for (const item of match[1].matchAll(/["'](\d+)["']/g)) {
        weights.add(Number(item[1]));
      }
    } else if (match[2]) {
      weights.add(Number(match[2]));
    }
  }
  return weights;
}

function checkCssFontWeights(loadedWeights, errors) {
  const allowedKeywords = new Set([
    "normal",
    "bold",
    "bolder",
    "lighter",
    "inherit",
    "initial",
    "unset",
    "revert",
    "revert-layer",
  ]);
  const sortedLoaded = [...loadedWeights].sort((a, b) => a - b);
  const cssFiles = [path.join(root, "app/globals.css"), ...collectCssFiles("components")];

  for (const filePath of cssFiles) {
    const rel = path.relative(root, filePath);
    const cleaned = stripCssComments(fs.readFileSync(filePath, "utf8"));
    const lines = cleaned.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const decls = lines[i].split(/[;}]/);
      for (const rawDecl of decls) {
        const decl = rawDecl.trim();
        if (!decl) continue;
        const braceIdx = decl.lastIndexOf("{");
        const propPart = braceIdx >= 0 ? decl.slice(braceIdx + 1).trim() : decl;
        const colonIdx = propPart.indexOf(":");
        if (colonIdx < 0) continue;
        const prop = propPart.slice(0, colonIdx).trim().toLowerCase();
        if (prop !== "font-weight") continue;
        const rawValue = propPart.slice(colonIdx + 1).trim();
        const value = rawValue.replace(/\s*!important\s*$/i, "").trim();
        if (!value || allowedKeywords.has(value.toLowerCase()) || /^var\(/i.test(value)) {
          continue;
        }
        if (/^\d+(?:\.\d+)?$/.test(value)) {
          const num = Number(value);
          if (!loadedWeights.has(num)) {
            errors.push(
              `${rel}:${i + 1} uses unloaded font-weight "${value}" (loaded fonts: ${sortedLoaded.join(", ")})`,
            );
          }
        }
      }
    }
  }
  return cssFiles.length;
}

const errors = [];

// 1. Validate DESIGN.md & app/globals.css token sync and @supports not parity
const designMd = readRepoFile("DESIGN.md");
const globalsCss = readRepoFile("app/globals.css");
const designTokens = parseDesignMdTokens(designMd);
const globalTokens = parseGlobalsTokens(globalsCss);

const designToGlobalMap = {
  canvas: "--paper",
  surface: "--surface",
  "surface-subtle": "--surface-subtle",
  "surface-raised": "--paper-raised",
  ink: "--ink",
  muted: "--muted",
  line: "--line",
  "line-strong": "--line-strong",
  "control-line": "--control-line",
  primary: "--accent-fill",
  "on-primary": "--on-accent",
  "primary-hover": "--accent-fill-hover",
  "primary-ink": "--accent-ink",
  "primary-tint": "--accent-tint",
  "primary-line": "--accent-line",
  info: "--info",
  "info-tint": "--info-tint",
  good: "--good",
  "good-bg": "--good-bg",
  "good-fill": "--good-fill",
  "on-good-fill": "--on-good-fill",
  caution: "--caution",
  "caution-bg": "--caution-bg",
  danger: "--danger",
  "danger-bg": "--danger-bg",
  "danger-fill": "--danger-fill",
  "on-danger-fill": "--on-danger-fill",
};

for (const mode of ["light", "dark"]) {
  for (const [designKey, cssVar] of Object.entries(designToGlobalMap)) {
    const expected = designTokens[mode][designKey];
    const actual = globalTokens[mode][cssVar];
    if (!expected) {
      errors.push(`DESIGN.md missing ${mode}.${designKey}`);
    } else if (!actual) {
      errors.push(`app/globals.css missing light-dark() token ${cssVar}`);
    } else if (expected !== actual) {
      errors.push(`Token mismatch (${mode}): DESIGN.md ${designKey}=${expected} vs app/globals.css ${cssVar}=${actual}`);
    }
  }
}

// Verify @supports not (color: light-dark(#000, #fff)) fallback blocks match :root light-dark() values
const supportsMatch = /@supports not \(color: light-dark\(#000, #fff\)\)\s*\{([\s\S]*?)\n  \}\n/.exec(
  globalsCss,
);
if (!supportsMatch) {
  errors.push("Missing @supports not (color: light-dark(#000, #fff)) block in app/globals.css");
} else {
  const blocks = supportsMatch[1].match(/:root[^{]*\{[^}]+\}/g) ?? [];
  if (blocks.length !== 3) {
    errors.push(`Expected 3 fallback blocks inside @supports not, found ${blocks.length}`);
  } else {
    const expectedModes = ["light", "dark", "dark"];
    blocks.forEach((block, idx) => {
      const mode = expectedModes[idx];
      const blockMap = {};
      for (const m of block.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{3,6})\s*;/g)) {
        blockMap[m[1]] = m[2].toUpperCase();
      }
      for (const [cssVar, expectedHex] of Object.entries(globalTokens[mode])) {
        if (blockMap[cssVar] !== expectedHex) {
          errors.push(
            `@supports not block ${idx} (${mode}) mismatch for ${cssVar}: expected ${expectedHex}, got ${blockMap[cssVar] ?? "missing"}`,
          );
        }
      }
    });
  }
}

// 2. Validate WCAG 2.2 AA contrast pairs across both light and dark modes
const contrastChecks = [
  // WCAG 2.2 SC 1.4.3 Contrast (Minimum) — 4.5:1 for normal text
  { fg: "--ink", bg: "--paper", min: 4.5, label: "body text on canvas" },
  { fg: "--ink", bg: "--surface", min: 4.5, label: "body text on surface" },
  { fg: "--ink", bg: "--surface-subtle", min: 4.5, label: "hovered menu text on surface-subtle" },
  { fg: "--ink", bg: "--paper-raised", min: 4.5, label: "hovered nav text on surface-raised" },
  { fg: "--muted", bg: "--paper", min: 4.5, label: "muted text on canvas" },
  { fg: "--muted", bg: "--surface", min: 4.5, label: "muted text on surface" },
  { fg: "--muted", bg: "--surface-subtle", min: 4.5, label: "code comment on surface-subtle" },
  { fg: "--accent-ink", bg: "--accent-tint", min: 4.5, label: "Study menu button / selected choice" },
  { fg: "--accent", bg: "--accent-tint", min: 4.5, label: "accent text on accent-tint" },
  { fg: "--accent-ink", bg: "--surface", min: 4.5, label: "accent link on surface" },
  { fg: "--accent-ink", bg: "--paper", min: 4.5, label: "accent link on canvas" },
  { fg: "--on-accent", bg: "--accent-fill", min: 4.5, label: "primary button label" },
  { fg: "--on-accent", bg: "--accent-fill-hover", min: 4.5, label: "primary button hover label" },
  { fg: "--info", bg: "--info-tint", min: 4.5, label: "citation chip text" },
  { fg: "--info", bg: "--surface-subtle", min: 4.5, label: "code title on surface-subtle" },
  { fg: "--good", bg: "--good-bg", min: 4.5, label: "correct choice text" },
  { fg: "--good", bg: "--surface-subtle", min: 4.5, label: "code string on surface-subtle" },
  { fg: "--on-good-fill", bg: "--good-fill", min: 4.5, label: "good badge text" },
  { fg: "--caution", bg: "--caution-bg", min: 4.5, label: "Materials highlight mark / caution badge" },
  { fg: "--caution", bg: "--surface-subtle", min: 4.5, label: "code number on surface-subtle" },
  { fg: "--danger", bg: "--danger-bg", min: 4.5, label: "wrong choice text" },
  { fg: "--on-danger-fill", bg: "--danger-fill", min: 4.5, label: "danger badge text" },
  { fg: "--code-keyword", bg: "--surface-subtle", min: 4.5, label: "code keyword on surface-subtle" },
  { fg: "--code-keyword", bg: "--surface", min: 4.5, label: "code keyword on surface" },

  // WCAG 2.2 SC 1.4.11 Non-text Contrast — 3.0:1 for interactive borders and UI icons
  { fg: "--control-line", bg: "--surface", min: 3.0, label: "interactive control border on surface" },
  { fg: "--control-line", bg: "--paper", min: 3.0, label: "interactive control border on canvas" },
  { fg: "--control-line", bg: "--surface-subtle", min: 3.0, label: "interactive control border on surface-subtle" },
  { fg: "--caution", bg: "--surface", min: 3.0, label: "context ring mid state on surface" },
  { fg: "--danger", bg: "--surface", min: 3.0, label: "context ring high state on surface" },
];

let pairsVerified = 0;
for (const mode of ["light", "dark"]) {
  for (const check of contrastChecks) {
    const fgHex = globalTokens[mode][check.fg];
    const bgHex = globalTokens[mode][check.bg];
    if (!fgHex || !bgHex) {
      errors.push(`Missing token for contrast check (${mode}): ${check.fg} on ${check.bg}`);
      continue;
    }
    const ratio = contrastRatio(fgHex, bgHex);
    pairsVerified++;
    if (ratio < check.min) {
      errors.push(
        `Contrast failure (${mode}) for ${check.label}: ${check.fg} (${fgHex}) on ${check.bg} (${bgHex}) = ${ratio.toFixed(2)}:1 < ${check.min}:1`,
      );
    }
  }
}

// 3. Reject unthemed color literals in component stylesheets
const componentFilesChecked = checkComponentCssLiterals(errors);

// 4. Ensure .chat-context-ring does not reintroduce sub-1 opacity hacks
const chatCss = stripCssComments(readRepoFile("components/chat/chat.css"));
const contextRingBlock = /\.chat-context-ring\s*\{([^}]*)\}/.exec(chatCss);
if (!contextRingBlock) {
  errors.push("Missing .chat-context-ring rule in components/chat/chat.css");
} else if (/\bopacity\s*:\s*0?\.\d+/i.test(contextRingBlock[1])) {
  errors.push(".chat-context-ring in components/chat/chat.css must not reduce default opacity");
}

// 5. Verify CSS numeric font-weight values are loaded in app/fonts.ts (legacy: app/layout.tsx)
const fontSourcePath = fs.existsSync(path.join(root, "app/fonts.ts"))
  ? "app/fonts.ts"
  : "app/layout.tsx";
const fontSource = readRepoFile(fontSourcePath);
const loadedFontWeights = parseLoadedFontWeights(fontSource);
let fontWeightFilesChecked = 0;
if (loadedFontWeights.size === 0) {
  errors.push(`Could not parse any loaded font weights from ${fontSourcePath}`);
} else {
  fontWeightFilesChecked = checkCssFontWeights(loadedFontWeights, errors);
}

// 6. Verify CSS custom property integrity, motion token parity, and off-scale literals
const tokenIntegrityFilesChecked = checkCssTokenIntegrity(designMd, errors);

if (errors.length > 0) {
  console.error("Contrast & token verification failed:\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}

const sortedWeights = [...loadedFontWeights].sort((a, b) => a - b).join(", ");
console.log(
  `Contrast & token verification passed (${pairsVerified} WCAG pairs verified across light/dark, ${componentFilesChecked} component stylesheets clean, ${fontWeightFilesChecked} stylesheets checked against loaded weights [${sortedWeights}], ${tokenIntegrityFilesChecked} stylesheets passed token integrity checks).`,
);
