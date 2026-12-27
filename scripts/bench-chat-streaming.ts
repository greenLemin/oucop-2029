import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import { remarkCitationLinks } from "../components/chat/citations";
import { splitStreamingMarkdownBlocks } from "../components/chat/markdown-blocks";
import {
  advanceCitationScan,
  createCitationScanState,
  filterReferencedCitations,
} from "../lib/chat/citations";

const CITATIONS = [
  { id: "S1", label: "PK Lecture 1", href: "/api/finals/pk/file/l1#page=2" },
  { id: "S2", label: "PK Lecture 2", href: "/api/finals/pk/file/l2#page=5" },
  { id: "S3", label: "PK Lecture 3", href: "/api/finals/pk/file/l3#page=9" },
  { id: "S4", label: "PK Lecture 4", href: "/api/finals/pk/file/l4#page=12" },
];

const REMARK_PLUGINS = [
  remarkGfm,
  remarkMath,
  [remarkCitationLinks, CITATIONS] as [typeof remarkCitationLinks, typeof CITATIONS],
];
const REHYPE_PLUGINS_PLAIN = [rehypeKatex];
const REHYPE_PLUGINS_HIGHLIGHT = [rehypeKatex, rehypeHighlight];
const DISALLOWED = ["img"];

function buildStreamingDocument(targetChars: number): string {
  const sections: string[] = [];
  let idx = 1;
  while (sections.join("\n\n").length < targetChars) {
    sections.push(
      [
        `## Section ${idx}: Clinical Pharmacokinetics & Dosing [S1]`,
        "",
        `Steady-state concentration depends on infusion rate $R_0$, clearance $CL = k_e V_d$, and dosing interval $\\tau$ [S1][S2]. ` +
          `When renal function declines, adjust the maintenance dose proportionally to maintain therapeutic exposure within target trough bounds [S3].`,
        "",
        "$$",
        `C_{ss,avg}^{(${idx})} = \\frac{F \\cdot D}{CL \\cdot \\tau} = \\frac{F \\cdot D}{k_e \\cdot V_d \\cdot \\tau}`,
        "$$",
        "",
        "```ts",
        `export function maintenanceDose${idx}(targetCss: number, cl: number, tau: number): number {`,
        "  const dose = targetCss * cl * tau;",
        "  return Math.round(dose * 10) / 10;",
        "}",
        "```",
        "",
        `| Parameter | Section ${idx} Estimate | Reference |`,
        "| --- | --- | --- |",
        `| Clearance ($CL$) | ${(4.2 + (idx % 5) * 0.3).toFixed(1)} L/h | [S2] |`,
        `| Volume ($V_d$) | ${(42 + idx).toFixed(0)} L | [S4] |`,
      ].join("\n"),
    );
    idx += 1;
  }
  return sections.join("\n\n").slice(0, targetChars);
}

function renderMarkdownBlock(content: string, highlight: boolean): string {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        remarkPlugins: REMARK_PLUGINS,
        rehypePlugins: highlight ? REHYPE_PLUGINS_HIGHLIGHT : REHYPE_PLUGINS_PLAIN,
        disallowedElements: DISALLOWED,
      },
      content,
    ),
  );
}

function runStreamingBench(doc: string, frames: number) {
  const frameLengths: number[] = [];
  for (let i = 1; i <= frames; i += 1) {
    frameLengths.push(Math.max(1, Math.round((doc.length * i) / frames)));
  }

  // Baseline: full-document ReactMarkdown + highlight on every frame.
  const baselineStart = performance.now();
  let baselineBytes = 0;
  for (const len of frameLengths) {
    const slice = doc.slice(0, len);
    baselineBytes += renderMarkdownBlock(slice, true).length;
  }
  const baselineMs = performance.now() - baselineStart;

  // Incremental: split into completed prefix blocks (memoized once) + tail (plain rehype).
  const cachedPrefixHtml = new Map<number, { content: string; html: string }>();
  let completedBlockParses = 0;
  let tailBlockParses = 0;

  const incrementalStart = performance.now();
  let incrementalBytes = 0;
  for (const len of frameLengths) {
    const slice = doc.slice(0, len);
    const { completed, tail } = splitStreamingMarkdownBlocks(slice);
    let frameBytes = 0;
    for (let i = 0; i < completed.length; i += 1) {
      const content = completed[i];
      const cached = cachedPrefixHtml.get(i);
      if (cached && cached.content === content) {
        frameBytes += cached.html.length;
      } else {
        const html = renderMarkdownBlock(content, true);
        cachedPrefixHtml.set(i, { content, html });
        completedBlockParses += 1;
        frameBytes += html.length;
      }
    }
    if (tail) {
      frameBytes += renderMarkdownBlock(tail, false).length;
      tailBlockParses += 1;
    }
    incrementalBytes += frameBytes;
  }
  // Final non-streaming pass (Requirement 5).
  const finalHtml = renderMarkdownBlock(doc, true);
  const incrementalMs = performance.now() - incrementalStart;

  // Citation scan comparison across the same frames.
  const citBaselineStart = performance.now();
  for (const len of frameLengths) {
    filterReferencedCitations(doc.slice(0, len), CITATIONS);
  }
  const citBaselineMs = performance.now() - citBaselineStart;

  const citIncStart = performance.now();
  const scanState = createCitationScanState();
  let scannedChars = 0;
  for (const len of frameLengths) {
    const { scannedChars: n } = advanceCitationScan(scanState, doc.slice(0, len));
    scannedChars += n;
  }
  const citIncMs = performance.now() - citIncStart;

  return {
    chars: doc.length,
    frames,
    baselineMs,
    incrementalMs,
    reductionPct: ((baselineMs - incrementalMs) / baselineMs) * 100,
    completedBlocks: cachedPrefixHtml.size,
    completedBlockParses,
    tailBlockParses,
    baselineBytes,
    incrementalBytes,
    finalHtmlLength: finalHtml.length,
    citBaselineMs,
    citIncMs,
    scannedChars,
  };
}

// Warm up JIT / KaTeX / highlight.js once.
renderMarkdownBlock(buildStreamingDocument(1500), true);

const bench10k = runStreamingBench(buildStreamingDocument(10_000), 150);
const bench20k = runStreamingBench(buildStreamingDocument(20_000), 300);

console.log("=== Chat Streaming Benchmark ===");
console.log(
  `10k chars / 150 frames: baseline=${bench10k.baselineMs.toFixed(1)}ms, incremental=${bench10k.incrementalMs.toFixed(1)}ms, reduction=${bench10k.reductionPct.toFixed(1)}%`,
);
console.log(
  `20k chars / 300 frames: baseline=${bench20k.baselineMs.toFixed(1)}ms, incremental=${bench20k.incrementalMs.toFixed(1)}ms, reduction=${bench20k.reductionPct.toFixed(1)}%`,
);
console.log(
  `20k prefix blocks: ${bench20k.completedBlocks} unique completed blocks, ${bench20k.completedBlockParses} parses (expected 1 parse/block)`,
);
console.log(
  `20k citations scan: baseline=${bench20k.citBaselineMs.toFixed(2)}ms, incremental=${bench20k.citIncMs.toFixed(2)}ms, scannedChars=${bench20k.scannedChars}`,
);

assert.equal(
  bench20k.completedBlockParses,
  bench20k.completedBlocks,
  "Every completed prefix block must be parsed exactly once",
);
assert.ok(
  bench20k.reductionPct >= 75,
  `Expected >= 75% reduction in total parse duration on 20k/300 frames, got ${bench20k.reductionPct.toFixed(1)}%`,
);
const scalingRatio = bench20k.incrementalMs / bench10k.incrementalMs;
console.log(
  `Incremental scaling ratio (20k/300f vs 10k/150f): ${scalingRatio.toFixed(2)}x (ideal linear ~2.0x, quadratic ~4.0x)`,
);
assert.ok(
  scalingRatio < 2.8,
  `Expected near-linear O(N) scaling ratio (< 2.8x for 2x input), got ${scalingRatio.toFixed(2)}x`,
);

console.log("Streaming benchmark passed all performance assertions.");
