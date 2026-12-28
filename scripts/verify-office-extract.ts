import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { Worker as NodeWorker } from "node:worker_threads";
import { strToU8, zipSync } from "fflate";
import {
  __setOfficeWorkerFactoryForTest,
  extractDocument,
} from "../components/chat/extract";
import { extractOfficeXmlEntries } from "../components/chat/office-archive";

/**
 * Minimal DOMParser shim for Node.js that mirrors browser DOMParser behavior
 * for Office XML (`<*:p>` paragraphs containing `<*:t>` text runs) and flags
 * malformed XML with a `parsererror` element.
 */
class NodeXmlElement {
  constructor(
    public readonly localName: string,
    public readonly children: NodeXmlElement[] = [],
    public textContent = "",
  ) {}

  getElementsByTagNameNS(_ns: string, name: string): NodeXmlElement[] {
    const out: NodeXmlElement[] = [];
    const visit = (node: NodeXmlElement) => {
      for (const child of node.children) {
        if (child.localName === name) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

class NodeDOMParser {
  parseFromString(xml: string) {
    const root = new NodeXmlElement("#document");
    const stack: { tag: string; node: NodeXmlElement }[] = [
      { tag: "#document", node: root },
    ];
    let hasError = false;
    const tokenRe = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<\/?[^>]+>|[^<]+/g;
    let matchedLen = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(xml)) !== null) {
      if (match.index !== matchedLen) {
        hasError = true;
        break;
      }
      matchedLen = tokenRe.lastIndex;
      const token = match[0];
      if (token.startsWith("<?") || token.startsWith("<!--")) continue;
      if (token.startsWith("</")) {
        const closeTag = token.slice(2, -1).trim();
        const top = stack.pop();
        if (!top || top.tag !== closeTag) {
          hasError = true;
          break;
        }
      } else if (token.startsWith("<")) {
        const selfClosing = token.endsWith("/>");
        const inner = token.slice(1, selfClosing ? -2 : -1).trim();
        if (!inner || inner.includes("<")) {
          hasError = true;
          break;
        }
        const tag = inner.split(/\s+/)[0];
        if (!/^[A-Za-z_][\w:.-]*$/.test(tag)) {
          hasError = true;
          break;
        }
        const localName = tag.includes(":") ? tag.split(":").pop()! : tag;
        const el = new NodeXmlElement(localName);
        stack[stack.length - 1].node.children.push(el);
        if (!selfClosing) stack.push({ tag, node: el });
      } else {
        if (stack.length > 1) {
          stack[stack.length - 1].node.textContent += decodeXmlEntities(token);
        } else if (token.trim()) {
          hasError = true;
          break;
        }
      }
    }
    if (matchedLen !== xml.length || stack.length !== 1 || root.children.length === 0) {
      hasError = true;
    }
    return {
      querySelector(selector: string) {
        return selector === "parsererror" && hasError ? {} : null;
      },
      getElementsByTagNameNS(ns: string, name: string) {
        return root.getElementsByTagNameNS(ns, name);
      },
    };
  }
}

(globalThis as unknown as { DOMParser: typeof NodeDOMParser }).DOMParser =
  NodeDOMParser;

const WORKER_MODULE_URL = pathToFileURL(
  path.resolve(process.cwd(), "components/chat/office-extract.worker.ts"),
).href;

const WORKER_BOOTSTRAP = `
import { parentPort } from "node:worker_threads";
globalThis.postMessage = (msg) => parentPort.postMessage(msg);
await import(${JSON.stringify(WORKER_MODULE_URL)});
parentPort.on("message", (data) => {
  if (typeof globalThis.onmessage === "function") {
    globalThis.onmessage({ data });
  }
});
`;

type TrackedWorkerStats = {
  created: number;
  terminated: number;
  transferredDetached: number;
};

function createThreadWorkerAdapter(stats: TrackedWorkerStats): Worker {
  stats.created++;
  const nodeWorker = new NodeWorker(WORKER_BOOTSTRAP, {
    eval: true,
    execArgv: ["--import", "tsx"],
  });

  const adapter: {
    onmessage: ((event: MessageEvent) => void) | null;
    onerror: ((event: ErrorEvent) => void) | null;
    onmessageerror: ((event: MessageEvent) => void) | null;
    postMessage: (message: unknown, transfer?: Transferable[]) => void;
    terminate: () => void;
  } = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(message: unknown, transfer?: Transferable[]) {
      const transferList = (transfer ?? []) as ArrayBuffer[];
      nodeWorker.postMessage(message, transferList);
      if (transferList.length > 0 && transferList[0].byteLength === 0) {
        stats.transferredDetached++;
      }
    },
    terminate() {
      stats.terminated++;
      void nodeWorker.terminate();
    },
  };

  nodeWorker.on("message", (data) => {
    adapter.onmessage?.({ data } as MessageEvent);
  });
  nodeWorker.on("error", (err) => {
    adapter.onerror?.({ message: err.message } as ErrorEvent);
  });

  return adapter as unknown as Worker;
}

function makeFile(bytes: Uint8Array, name: string, type = "application/octet-stream"): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type });
}

function makeDocxXml(paragraphs: string[][]): string {
  const body = paragraphs
    .map(
      (runs) =>
        `<w:p>${runs.map((text) => `<w:r><w:t>${text}</w:t></w:r>`).join("")}</w:p>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

function makeSlideXml(paragraphs: string[][]): string {
  const body = paragraphs
    .map(
      (runs) =>
        `<a:p>${runs.map((text) => `<a:r><a:t>${text}</a:t></a:r>`).join("")}</a:p>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>${body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
}

function makeZipBombFixture(): Uint8Array {
  const validZip = zipSync({
    "word/document.xml": strToU8(makeDocxXml([["Safe"]])),
  });
  // Patch the central directory uncompressed size (offset +24) to 150 MiB (> 100 MiB MAX_EXPANDED).
  const copy = new Uint8Array(validZip);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  let patched = false;
  for (let i = 0; i + 46 <= copy.length; i++) {
    if (view.getUint32(i, true) === 0x02014b50) {
      view.setUint32(i + 24, 150 * 1024 * 1024, true);
      patched = true;
      break;
    }
  }
  assert.ok(patched, "Expected to patch central directory header in ZIP bomb fixture");
  return copy;
}

async function runSuite(mode: "fallback" | "worker") {
  const stats: TrackedWorkerStats = {
    created: 0,
    terminated: 0,
    transferredDetached: 0,
  };
  const prevWorker = globalThis.Worker;

  if (mode === "fallback") {
    (globalThis as unknown as { Worker: unknown }).Worker = undefined;
    __setOfficeWorkerFactoryForTest(null);
  } else {
    (globalThis as unknown as { Worker: unknown }).Worker = function MockWorker() {};
    __setOfficeWorkerFactoryForTest(() => createThreadWorkerAdapter(stats));
  }

  try {
    // 1. DOCX text parity
    const docxBytes = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
      "word/document.xml": strToU8(
        makeDocxXml([
          ["Pharmacology ", "Notes"],
          [""],
          ["Beta-blockers &amp; ACE inhibitors"],
        ]),
      ),
    });
    const docxPages = await extractDocument(makeFile(docxBytes, "lecture.docx"));
    assert.deepEqual(docxPages, [
      {
        content: "Pharmacology Notes\nBeta-blockers & ACE inhibitors",
        locator: { section: "Document" },
      },
    ]);

    // 2. PPTX slide ordering from OOXML presentation metadata (reordered slides + deleted-slide gaps)
    const pptxBytes = zipSync({
      "ppt/presentation.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>` +
          `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
          `<p:sldIdLst>` +
          `<!-- <p:sldId id="999" r:id="rId99"/> -->` +
          `<p:sldId id="256" r:id="rId3"/>` +
          `<p:sldId r:id='rId1' id='257'/>` +
          `<p:sldId id="258" r:id="rId10"/>` +
          `<p:sldId id="259" r:id="rId1"/>` +
          `</p:sldIdLst>` +
          `</p:presentation>`,
      ),
      "ppt/_rels/presentation.xml.rels": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>` +
          `<Relationship Target='slides/slide1.xml' Id='rId1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide'/>` +
          `<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide10.xml"/>` +
          `</Relationships>`,
      ),
      "ppt/slides/slide10.xml": strToU8(makeSlideXml([["Slide Three (from slide10)"]])),
      "ppt/slides/slide3.xml": strToU8(makeSlideXml([["Slide One"], ["Intro"]])),
      "ppt/slides/slide1.xml": strToU8(makeSlideXml([["Slide ", "Two"]])),
    });
    const pptxPages = await extractDocument(makeFile(pptxBytes, "deck.pptx"));
    assert.deepEqual(pptxPages, [
      { content: "Slide One\nIntro", locator: { slide: 1 } },
      { content: "Slide Two", locator: { slide: 2 } },
      { content: "Slide Three (from slide10)", locator: { slide: 3 } },
    ]);

    // 2b. PPTX absolute/relative/backslash Target paths + orphaned slide XML ignored
    const pptxPathsAndOrphanBytes = zipSync({
      "ppt/presentation.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>` +
          `<ns0:presentation xmlns:ns0="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
          `<ns0:sldIdLst>` +
          `<ns0:sldId id="300" rel:id="rIdAbs"/>` +
          `<ns0:sldId id="301" rel:id="rIdDot"/>` +
          `<ns0:sldId id="302" rel:id="rIdParent"/>` +
          `<ns0:sldId id="303" rel:id="rIdBackslash"/>` +
          `<ns0:sldId id="304" rel:id="rIdExternal"/>` +
          `<ns0:sldId id="305" rel:id="rIdEscape"/>` +
          `</ns0:sldIdLst>` +
          `</ns0:presentation>`,
      ),
      "ppt/_rels/presentation.xml.rels": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>` +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rIdAbs" Target="/ppt/slides/slide4.xml"/>` +
          `<Relationship Id="rIdDot" Target="./slides/slide2.xml"/>` +
          `<Relationship Target="../ppt/slides/slide7.xml" Id="rIdParent"/>` +
          `<Relationship Id="rIdBackslash" Target="slides\\slide5.xml"/>` +
          `<Relationship Id="rIdExternal" Target="slides/slide9.xml" TargetMode="External"/>` +
          `<Relationship Id="rIdEscape" Target="../../ppt/slides/slide9.xml"/>` +
          `</Relationships>`,
      ),
      "ppt/slides/slide2.xml": strToU8(makeSlideXml([["Dot Relative Slide"]])),
      "ppt/slides/slide4.xml": strToU8(makeSlideXml([["Absolute Path Slide"]])),
      "ppt/slides/slide5.xml": strToU8(makeSlideXml([["Backslash Path Slide"]])),
      "ppt/slides/slide7.xml": strToU8(makeSlideXml([["Parent Relative Slide"]])),
      "ppt/slides/slide9.xml": strToU8(makeSlideXml([["Orphaned Slide Should Be Ignored"]])),
    });
    const pptxPathsAndOrphanPages = await extractDocument(
      makeFile(pptxPathsAndOrphanBytes, "paths-and-orphans.pptx"),
    );
    assert.deepEqual(pptxPathsAndOrphanPages, [
      { content: "Absolute Path Slide", locator: { slide: 1 } },
      { content: "Dot Relative Slide", locator: { slide: 2 } },
      { content: "Parent Relative Slide", locator: { slide: 3 } },
      { content: "Backslash Path Slide", locator: { slide: 4 } },
    ]);

    // 2c. PPTX missing-metadata fallback sorts slideN.xml numerically with sequential 1-based locators
    const pptxFallbackBytes = zipSync({
      "ppt/presentation.xml": strToU8("<p:presentation/>"),
      "ppt/slides/slide10.xml": strToU8(makeSlideXml([["Slide Ten"]])),
      "ppt/slides/slide2.xml": strToU8(makeSlideXml([["Slide ", "Two"]])),
      "ppt/slides/slide1.xml": strToU8(makeSlideXml([["Slide One"], ["Intro"]])),
    });
    const pptxFallbackPages = await extractDocument(
      makeFile(pptxFallbackBytes, "fallback-deck.pptx"),
    );
    assert.deepEqual(pptxFallbackPages, [
      { content: "Slide One\nIntro", locator: { slide: 1 } },
      { content: "Slide Two", locator: { slide: 2 } },
      { content: "Slide Ten", locator: { slide: 3 } },
    ]);

    // 2d. PPTX unresolved/malformed metadata fallback yields sequential 1-based locators
    const pptxUnresolvedMetaBytes = zipSync({
      "ppt/presentation.xml": strToU8(
        `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rIdMissing"/></p:sldIdLst></p:presentation>`,
      ),
      "ppt/_rels/presentation.xml.rels": strToU8(
        `<Relationships><Relationship Id="rIdOther" Target="slides/slide999.xml"/></Relationships>`,
      ),
      "ppt/slides/slide8.xml": strToU8(makeSlideXml([["Fallback Second"]])),
      "ppt/slides/slide3.xml": strToU8(makeSlideXml([["Fallback First"]])),
    });
    const pptxUnresolvedMetaPages = await extractDocument(
      makeFile(pptxUnresolvedMetaBytes, "unresolved-meta.pptx"),
    );
    assert.deepEqual(pptxUnresolvedMetaPages, [
      { content: "Fallback First", locator: { slide: 1 } },
      { content: "Fallback Second", locator: { slide: 2 } },
    ]);

    // 3. Missing word/document.xml
    const missingDocx = zipSync({
      "[Content_Types].xml": strToU8("<Types/>"),
    });
    await assert.rejects(
      () => extractDocument(makeFile(missingDocx, "missing.docx")),
      { message: "Document text is missing" },
    );

    // 4. Invalid archive
    await assert.rejects(
      () =>
        extractDocument(
          makeFile(new Uint8Array([0x01, 0x02, 0x03, 0x04]), "broken.docx"),
        ),
      { message: "Invalid document archive" },
    );

    // 5. ZIP bomb limit
    await assert.rejects(
      () => extractDocument(makeFile(makeZipBombFixture(), "bomb.docx")),
      { message: "Document archive exceeds extraction limits" },
    );

    // 6. Malformed XML
    const badXmlDocx = zipSync({
      "word/document.xml": strToU8("<w:document><w:body><w:p>unclosed"),
    });
    await assert.rejects(
      () => extractDocument(makeFile(badXmlDocx, "malformed.docx")),
      { message: "Invalid document XML" },
    );

    if (mode === "worker") {
      assert.equal(stats.created, 9, "Expected 9 worker invocations in worker suite");
      assert.equal(
        stats.terminated,
        stats.created,
        "Expected every worker to be terminated in finally",
      );
      assert.equal(
        stats.transferredDetached,
        stats.created,
        "Expected ArrayBuffer to be transferred (zero-copy) on every worker call",
      );

      // 7. Worker runtime error rejects cleanly and still terminates worker
      let errorTerminated = false;
      __setOfficeWorkerFactoryForTest(() => {
        const failingWorker: {
          onmessage: ((event: MessageEvent) => void) | null;
          onerror: ((event: ErrorEvent) => void) | null;
          onmessageerror: ((event: MessageEvent) => void) | null;
          postMessage: () => void;
          terminate: () => void;
        } = {
          onmessage: null,
          onerror: null,
          onmessageerror: null,
          postMessage() {
            queueMicrotask(() => {
              failingWorker.onerror?.({
                message: "Simulated worker crash",
              } as ErrorEvent);
            });
          },
          terminate() {
            errorTerminated = true;
          },
        };
        return failingWorker as unknown as Worker;
      });
      await assert.rejects(
        () => extractDocument(makeFile(docxBytes, "crash.docx")),
        { message: "Simulated worker crash" },
      );
      assert.ok(errorTerminated, "Expected worker.terminate() on runtime error");

      // 8. AbortSignal cancels pending worker and terminates it
      let abortTerminated = false;
      const controller = new AbortController();
      __setOfficeWorkerFactoryForTest(() => {
        const hangingWorker = {
          onmessage: null,
          onerror: null,
          onmessageerror: null,
          postMessage() {
            setTimeout(() => controller.abort(), 5);
          },
          terminate() {
            abortTerminated = true;
          },
        };
        return hangingWorker as unknown as Worker;
      });
      await assert.rejects(
        () =>
          extractDocument(makeFile(docxBytes, "aborted.docx"), {
            signal: controller.signal,
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );
      assert.ok(abortTerminated, "Expected worker.terminate() on abort");

      // 9. Worker creation failures (CSP/dynamic import) fall back to main-thread extraction.
      let creationAttempts = 0;
      __setOfficeWorkerFactoryForTest(() => {
        creationAttempts++;
        throw new Error("Simulated CSP worker block");
      });
      const cspFallbackPages = await extractDocument(
        makeFile(docxBytes, "csp-fallback.docx"),
      );
      assert.equal(creationAttempts, 1);
      assert.deepEqual(cspFallbackPages, docxPages);

      // 10. Async worker chunk-load rejection falls back too.
      __setOfficeWorkerFactoryForTest(async () => {
        creationAttempts++;
        throw new Error("Simulated worker chunk load failure");
      });
      const chunkFallbackPages = await extractDocument(
        makeFile(pptxBytes, "chunk-fallback.pptx"),
      );
      assert.equal(creationAttempts, 2);
      assert.deepEqual(chunkFallbackPages, pptxPages);

      // 11. Synchronous postMessage failure before transfer falls back.
      let postFailureTerminated = false;
      __setOfficeWorkerFactoryForTest(
        () =>
          ({
            onmessage: null,
            onerror: null,
            onmessageerror: null,
            postMessage() {
              throw new Error("Simulated postMessage failure");
            },
            terminate() {
              postFailureTerminated = true;
            },
          }) as unknown as Worker,
      );
      const postFailurePages = await extractDocument(
        makeFile(docxBytes, "post-failure.docx"),
      );
      assert.deepEqual(postFailurePages, docxPages);
      assert.ok(
        postFailureTerminated,
        "Expected worker.terminate() after postMessage failure",
      );

      // 12. Abort during worker load still rejects and never falls back.
      const loadAbortController = new AbortController();
      let abortedLoadAttempts = 0;
      __setOfficeWorkerFactoryForTest(async () => {
        abortedLoadAttempts++;
        loadAbortController.abort();
        throw new Error("Simulated worker load failure after abort");
      });
      await assert.rejects(
        () =>
          extractDocument(makeFile(docxBytes, "aborted-load.docx"), {
            signal: loadAbortController.signal,
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );
      assert.equal(abortedLoadAttempts, 1);
    }
  } finally {
    __setOfficeWorkerFactoryForTest(null);
    (globalThis as unknown as { Worker: unknown }).Worker = prevWorker;
  }
}

async function measureEventLoopLag(fn: () => Promise<void>): Promise<{
  durationMs: number;
  maxLagMs: number;
  ticks: number;
}> {
  const intervalMs = 5;
  let lastTick = performance.now();
  let maxLagMs = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - intervalMs);
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
    ticks++;
  }, intervalMs);

  const start = performance.now();
  let durationMs = 0;
  try {
    await fn();
    durationMs = performance.now() - start;
    // Allow at least one pending timer callback to fire so synchronous freezes are measured.
    await new Promise((resolve) => setTimeout(resolve, intervalMs * 2));
    const trailingLag = Math.max(0, performance.now() - lastTick - intervalMs);
    if (trailingLag > maxLagMs) maxLagMs = trailingLag;
  } finally {
    clearInterval(timer);
  }
  return { durationMs, maxLagMs, ticks };
}

function makeIncompressibleBytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 0x12345678;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

function buildLargePptxFixture(slideCount: number, paragraphsPerSlide: number): Uint8Array {
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8("<Types/>"),
    // Simulate realistic embedded lecture deck images so the PPTX archive is multi-megabyte.
    "ppt/media/image1.bin": makeIncompressibleBytes(1.5 * 1024 * 1024, 0x9e3779b9),
    "ppt/media/image2.bin": makeIncompressibleBytes(1.5 * 1024 * 1024, 0x85ebca6b),
  };
  for (let s = 1; s <= slideCount; s++) {
    const paragraphs: string[][] = [];
    for (let p = 0; p < paragraphsPerSlide; p++) {
      const seed = ((s * 7919 + p * 104729) >>> 0).toString(36);
      paragraphs.push([
        `Slide ${s} paragraph ${p} pharmacokinetic clearance Cmax AUC0-inf ${seed} `,
        `half-life elimination constant Vd=${((s + p) % 97) + 1}L/kg token-${(s * 31 + p * 17).toString(36)}`,
      ]);
    }
    files[`ppt/slides/slide${s}.xml`] = strToU8(makeSlideXml(paragraphs));
  }
  return zipSync(files, { level: 6 });
}

async function runResponsivenessBenchmark() {
  const pptxBytes = buildLargePptxFixture(50, 120);
  const sizeMiB = pptxBytes.byteLength / (1024 * 1024);
  console.log(
    `Generated large PPTX fixture: ${pptxBytes.byteLength} B (${sizeMiB.toFixed(2)} MiB compressed, 50 slides)`,
  );

  // Baseline (before): synchronous archive extraction + synchronous DOMParser loop on main thread.
  const baselineFile = makeFile(pptxBytes, "large-deck.pptx");
  const baselineBuffer = await baselineFile.arrayBuffer();
  const baseline = await measureEventLoopLag(async () => {
    const entries = extractOfficeXmlEntries(baselineBuffer, "pptx");
    const parser = new NodeDOMParser();
    const pages = entries.map((entry) => {
      const doc = parser.parseFromString(entry.xml);
      if (doc.querySelector("parsererror")) throw new Error("Invalid document XML");
      const content = Array.from(doc.getElementsByTagNameNS("*", "p"))
        .map((p) =>
          Array.from(p.getElementsByTagNameNS("*", "t"))
            .map((t) => t.textContent || "")
            .join(""),
        )
        .filter(Boolean)
        .join("\n");
      return { content, locator: entry.locator };
    });
    assert.equal(pages.length, 50);
  });

  // After: Web Worker archive extraction + time-sliced per-slide DOMParser loop.
  // Take the median of several runs so one GC/scheduler outlier cannot make the
  // timing comparison flaky.
  const stats: TrackedWorkerStats = {
    created: 0,
    terminated: 0,
    transferredDetached: 0,
  };
  const prevWorker = globalThis.Worker;
  (globalThis as unknown as { Worker: unknown }).Worker = function MockWorker() {};
  __setOfficeWorkerFactoryForTest(() => createThreadWorkerAdapter(stats));
  const afterRuns: { durationMs: number; maxLagMs: number; ticks: number }[] = [];
  try {
    for (let run = 0; run < 3; run++) {
      const workerFile = makeFile(pptxBytes, "large-deck.pptx");
      afterRuns.push(
        await measureEventLoopLag(async () => {
          const pages = await extractDocument(workerFile);
          assert.equal(pages?.length, 50);
        }),
      );
    }
  } finally {
    __setOfficeWorkerFactoryForTest(null);
    (globalThis as unknown as { Worker: unknown }).Worker = prevWorker;
  }
  const median = (values: number[]) =>
    [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const after = {
    durationMs: median(afterRuns.map((run) => run.durationMs)),
    maxLagMs: median(afterRuns.map((run) => run.maxLagMs)),
    ticks: median(afterRuns.map((run) => run.ticks)),
  };

  console.log(
    `Responsiveness benchmark (5ms timer):
  Before (sync main thread): maxLag=${baseline.maxLagMs.toFixed(1)} ms, duration=${baseline.durationMs.toFixed(1)} ms, timerTicks=${baseline.ticks}
  After  (worker + yields) : maxLag=${after.maxLagMs.toFixed(1)} ms, duration=${after.durationMs.toFixed(1)} ms, timerTicks=${after.ticks} (median of 3)`,
  );
  assert.ok(
    after.maxLagMs < baseline.maxLagMs,
    `Expected worker + yielding max lag (${after.maxLagMs.toFixed(1)} ms) to be lower than synchronous baseline (${baseline.maxLagMs.toFixed(1)} ms)`,
  );
  assert.ok(
    after.ticks > baseline.ticks,
    `Expected more responsive timer ticks during extraction (${after.ticks} vs ${baseline.ticks})`,
  );
}

async function main() {
  await runSuite("fallback");
  console.log("PASS: fallback path regression suite");
  await runSuite("worker");
  console.log("PASS: worker path regression suite");
  await runResponsivenessBenchmark();
  console.log("PASS: office extraction responsiveness benchmark");
}

await main();
