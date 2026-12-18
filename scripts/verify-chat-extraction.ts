import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { zipSync, strToU8 } from "fflate";
import {
  LIMIT,
  MAX_ARCHIVE_ENTRIES,
  MAX_EXPANDED,
  extractOfficeArchive,
  xmlText,
} from "../components/chat/office-extract";
import {
  packExtractionBatches,
  runWithConcurrency,
  uploadExtractedPages,
  type Page,
} from "../components/chat/extract";

// 1. XML text extraction & entity decoding parity tests
{
  const docxXml =
    '\uFEFF<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    "<w:body>" +
    "<w:p><w:r><w:t>Hello &amp; welcome &lt;student&gt; &quot;A&quot; &apos;B&apos;</w:t></w:r></w:p>" +
    "<w:p/>" +
    "<w:p><w:r><w:t></w:t></w:r></w:p>" +
    '<w:p><w:r><w:t xml:space="preserve">  spaced </w:t></w:r><w:r><w:t>words &#169; &#x1F48A;</w:t></w:r></w:p>' +
    "<w:p><!-- comment ignored --><w:r><w:t><![CDATA[raw <tag> & literal]]></w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>Outer </w:t></w:r><w:txbxContent><w:p><w:r><w:t>Inner</w:t></w:r></w:p></w:txbxContent><w:r><w:t> End</w:t></w:r></w:p>" +
    "</w:body></w:document>";

  assert.equal(
    xmlText(docxXml),
    [
      `Hello & welcome <student> "A" 'B'`,
      `  spaced words © 💊`,
      `raw <tag> & literal`,
      `Outer Inner End`,
      `Inner`,
    ].join("\n"),
  );

  // PowerPoint namespaces & default namespace
  const pptxXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    "<p:cSld><p:spTree><p:sp><p:txBody>" +
    "<a:p><a:r><a:t>Slide 1</a:t></a:r></a:p>" +
    "<a:p><a:r><a:t>Line\r\nTwo</a:t></a:r></a:p>" +
    "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
  assert.equal(xmlText(pptxXml), "Slide 1\nLine\nTwo");

  // Unprefixed p and t elements
  assert.equal(
    xmlText("<doc><p><t>Plain</t></p><p><t>Second</t></p></doc>"),
    "Plain\nSecond",
  );

  // Attribute using namespace declared later on same element
  assert.equal(
    xmlText(
      '<w:doc w:id="1" xmlns:w="http://example.com"><w:p><w:t>OK</w:t></w:p></w:doc>',
    ),
    "OK",
  );

  // Malformed XML cases must throw "Invalid document XML"
  const malformedCases = [
    "",
    "   ",
    "<w:doc xmlns:w='urn:x'><w:p><w:t>unclosed</w:t></w:doc>",
    "<doc><p><t>mismatch</p></t></doc>",
    "<doc><p><t>bad &unknown; entity</t></p></doc>",
    "<doc><p><t>dangling & amp</t></p></doc>",
    "<w:p><w:t>unbound prefix</w:t></w:p>",
    "<a/><b/>",
    "<doc><!-- bad -- comment --></doc>",
    "<doc><!-- unclosed comment</doc>",
    "<doc><![CDATA[unclosed</doc>",
    "<doc>illegal ]]> in text</doc>",
    '<doc a="1" a="2"><p><t>dup attr</t></p></doc>',
    '<doc a="x<y"><p><t>lt in attr</t></p></doc>',
    "<doc><p><t>&#0;</t></p></doc>",
    "<doc><p><t>&#xD800;</t></p></doc>",
  ];
  for (const bad of malformedCases) {
    assert.throws(
      () => xmlText(bad),
      { message: "Invalid document XML" },
      `Expected malformed XML to throw: ${bad}`,
    );
  }
}

// 2. Archive extraction & safety checks
{
  const docxBytes = zipSync({
    "word/document.xml": strToU8(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Study notes</w:t></w:r></w:p></w:body></w:document>',
    ),
  });
  const docxResult = extractOfficeArchive(docxBytes, "notes.docx");
  assert.deepEqual(docxResult, [
    { content: "Study notes", locator: { section: "Document" } },
  ]);

  const pptxBytes = zipSync({
    "ppt/slides/slide10.xml": strToU8(
      '<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:t>Ten</a:t></a:p></p:sld>',
    ),
    "ppt/slides/slide2.xml": strToU8(
      '<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:t>Two</a:t></a:p></p:sld>',
    ),
    "ppt/slides/slide1.xml": strToU8(
      '<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:t>One</a:t></a:p></p:sld>',
    ),
  });
  const pptxResult = extractOfficeArchive(pptxBytes, "deck.pptx");
  assert.deepEqual(pptxResult, [
    { content: "One", locator: { slide: 1 } },
    { content: "Two", locator: { slide: 2 } },
    { content: "Ten", locator: { slide: 10 } },
  ]);

  // Missing word/document.xml
  const emptyDocx = zipSync({ "word/styles.xml": strToU8("<styles/>") });
  assert.throws(() => extractOfficeArchive(emptyDocx, "empty.docx"), {
    message: "Document text is missing",
  });

  // Invalid archive
  assert.throws(
    () => extractOfficeArchive(strToU8("not a zip archive"), "bad.docx"),
    { message: "Invalid document archive" },
  );

  // > 25 MiB file limit
  assert.throws(
    () => extractOfficeArchive(new Uint8Array(LIMIT + 1), "huge.docx"),
    { message: "File exceeds the 25 MB limit" },
  );

  // Synthetic central directory header builder for ZIP bomb / limits tests
  function makeCdEntry(uncompressedSize: number, compressedSize: number) {
    const entry = new Uint8Array(46);
    const view = new DataView(entry.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint32(20, compressedSize, true);
    view.setUint32(24, uncompressedSize, true);
    return entry;
  }

  // > 100 MiB expanded size
  assert.throws(
    () =>
      extractOfficeArchive(
        makeCdEntry(MAX_EXPANDED + 1, MAX_EXPANDED + 1),
        "expanded.docx",
      ),
    { message: "Document archive exceeds extraction limits" },
  );

  // > 200x compression ratio for > 1 MiB entry
  assert.throws(
    () =>
      extractOfficeArchive(makeCdEntry(2 * 1024 * 1024, 1024), "bomb.docx"),
    { message: "Document archive exceeds extraction limits" },
  );

  // > 5,000 entries cap
  const manyEntries = new Uint8Array((MAX_ARCHIVE_ENTRIES + 1) * 46);
  const manyView = new DataView(manyEntries.buffer);
  for (let i = 0; i <= MAX_ARCHIVE_ENTRIES; i++) {
    manyView.setUint32(i * 46, 0x02014b50, true);
    manyView.setUint32(i * 46 + 20, 10, true);
    manyView.setUint32(i * 46 + 24, 10, true);
  }
  assert.throws(() => extractOfficeArchive(manyEntries, "many.docx"), {
    message: "Document archive exceeds extraction limits",
  });
}

// 3. Byte-bounded & count-bounded batch packing
{
  assert.deepEqual(packExtractionBatches([]), [
    { pages: [], offset: 0, done: true },
  ]);

  const smallPages: Page[] = Array.from({ length: 250 }, (_, i) => ({
    content: `Page ${i + 1}`,
    locator: { page: i + 1 },
  }));
  const smallBatches = packExtractionBatches(smallPages);
  assert.equal(smallBatches.length, 3);
  assert.equal(smallBatches[0].offset, 0);
  assert.equal(smallBatches[0].pages.length, 100);
  assert.equal(smallBatches[0].done, false);
  assert.equal(smallBatches[1].offset, 100);
  assert.equal(smallBatches[1].pages.length, 100);
  assert.equal(smallBatches[1].done, false);
  assert.equal(smallBatches[2].offset, 200);
  assert.equal(smallBatches[2].pages.length, 50);
  assert.equal(smallBatches[2].done, true);

  // Multi-byte UTF-8 pages (~76 KB each) must pack under 1.5 MiB serialized JSON
  const heavyPages: Page[] = Array.from({ length: 60 }, (_, i) => ({
    content: "💊".repeat(9500), // 19,000 UTF-16 code units, 38,000 UTF-8 bytes
    locator: { page: i + 1 },
  }));
  const heavyBatches = packExtractionBatches(heavyPages);
  assert.ok(heavyBatches.length >= 2, "Heavy pages should split by byte limit");
  const encoder = new TextEncoder();
  let expectedOffset = 0;
  for (let i = 0; i < heavyBatches.length; i++) {
    const batch = heavyBatches[i];
    const bytes = encoder.encode(JSON.stringify(batch)).byteLength;
    assert.ok(
      bytes <= 1_500_000,
      `Batch ${i} serialized size ${bytes} exceeded 1.5 MiB`,
    );
    assert.ok(batch.pages.length <= 100);
    assert.equal(batch.offset, expectedOffset);
    assert.equal(batch.done, i === heavyBatches.length - 1);
    expectedOffset += batch.pages.length;
  }
  assert.equal(expectedOffset, heavyPages.length);
}

// 4. Concurrency ordering test (mimicking saveExtractedPages DB semantics)
{
  const totalPages = 450;
  const pages: Page[] = Array.from({ length: totalPages }, (_, i) => ({
    content: `Chunk text for page ${i + 1}`,
    locator: { page: i + 1 },
  }));

  const delaysByOffset: Record<number, number> = {
    0: 90,
    100: 15,
    200: 55,
    300: 10,
    400: 5,
  };
  let inFlight = 0;
  let maxInFlight = 0;
  let doneTrueSeen = false;
  const storedChunks = new Map<number, Page>();
  let attachmentStatus = "uploaded";

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as {
      pages: Page[];
      offset: number;
      done: boolean;
    };
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    assert.equal(
      doneTrueSeen,
      false,
      "No request may start after the final done:true batch",
    );
    if (payload.done) {
      assert.equal(
        inFlight,
        1,
        "Final done:true batch must run only after all earlier batches finish",
      );
      doneTrueSeen = true;
    }
    await new Promise((r) => setTimeout(r, delaysByOffset[payload.offset] ?? 5));
    for (let i = 0; i < payload.pages.length; i++) {
      storedChunks.set(payload.offset + i, payload.pages[i]);
    }
    attachmentStatus = payload.done ? "ready" : "processing";
    inFlight--;
    return new Response(JSON.stringify({ status: attachmentStatus }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await uploadExtractedPages("t1", "a1", pages, "/api/chat");
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.ok(
    maxInFlight >= 2 && maxInFlight <= 4,
    `Expected bounded concurrency 2..4, got ${maxInFlight}`,
  );
  assert.equal(attachmentStatus, "ready");
  assert.equal(storedChunks.size, totalPages);
  for (let i = 0; i < totalPages; i++) {
    const chunk = storedChunks.get(i);
    assert.ok(chunk, `Missing ordinal ${i}`);
    assert.equal(chunk.content, `Chunk text for page ${i + 1}`);
    assert.equal(chunk.locator.page, i + 1);
  }

  // Failure in an earlier batch must prevent done:true from being sent
  let failedDoneTrueSent = false;
  let failedStatus = "uploaded";
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body)) as {
      offset: number;
      done: boolean;
    };
    if (payload.done) failedDoneTrueSent = true;
    if (payload.offset === 100) {
      return new Response(JSON.stringify({ error: "Simulated DB error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    failedStatus = payload.done ? "ready" : "processing";
    return new Response(JSON.stringify({ status: failedStatus }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () => uploadExtractedPages("t1", "a1", pages, "/api/chat"),
      { message: "Simulated DB error" },
    );
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(
    failedDoneTrueSent,
    false,
    "done:true must not be sent if an earlier batch failed",
  );
  assert.notEqual(failedStatus, "ready");
}

// 5. Bounded concurrency helper test
{
  let active = 0;
  let peak = 0;
  const order: number[] = [];
  await runWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    order.push(item);
    active--;
  });
  assert.equal(peak, 2);
  assert.equal(order.length, 5);
}

// 6. Static regression test: main-thread extract.ts must not use unzipSync or DOMParser
{
  const extractSource = readFileSync(
    new URL("../components/chat/extract.ts", import.meta.url),
    "utf8",
  );
  assert.equal(
    extractSource.includes("unzipSync"),
    false,
    "components/chat/extract.ts must not run unzipSync on the main thread",
  );
  assert.equal(
    extractSource.includes("DOMParser"),
    false,
    "components/chat/extract.ts must not run DOMParser on the main thread",
  );
  assert.ok(
    extractSource.includes("office-extract.worker"),
    "components/chat/extract.ts must delegate Office extraction to office-extract.worker",
  );
}

console.log("Chat extraction unit, concurrency, and regression tests passed.");
