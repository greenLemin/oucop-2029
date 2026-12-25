import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  isEligibleFocusable,
  resolveNextTrapFocusIndex,
  type FocusableCandidate,
} from "../hooks/use-modal-focus-trap";
import {
  clampPageNumber,
  DEFAULT_DRAWER_WIDTH_PCT,
  describeDrawerWidth,
  DRAWER_WIDTH_PRESETS,
  isDrawerEscapeFocus,
  mergeDocumentTotal,
  nextCitationTab,
  nextDrawerWidthPreset,
} from "../lib/finals/citation-navigation";
import { parseCoursePdfHref } from "../lib/finals/links";
import {
  pdfObjectKey,
  servePdfFromBucket,
  verifyStoredPdfWithBucket,
  type PdfStorageBucket,
} from "../lib/finals/pdf-serving";
import type { Document } from "../lib/finals/types";
import { formatCitationLabel } from "../components/finals/Shared";

// 1. PDF href parsing and citation label normalization
assert.deepEqual(parseCoursePdfHref("/api/finals/pharmacokinetics/file/pk-lecture-1#page=4"), {
  course: "pharmacokinetics",
  documentId: "pk-lecture-1",
  page: 4,
});
assert.deepEqual(
  parseCoursePdfHref("https://app.example/api/finals/pharmacokinetics/file/pk-lecture-1?download=1#page=12"),
  { course: "pharmacokinetics", documentId: "pk-lecture-1", page: 12 },
);
assert.deepEqual(parseCoursePdfHref("/api/finals/px%20course/file/doc%201#foo=2&page=7"), {
  course: "px course",
  documentId: "doc 1",
  page: 7,
});
assert.deepEqual(parseCoursePdfHref("/api/finals/x/file/y"), {
  course: "x",
  documentId: "y",
  page: null,
});
assert.deepEqual(parseCoursePdfHref("/api/finals/x/file/y#page=0"), {
  course: "x",
  documentId: "y",
  page: null,
});
assert.deepEqual(parseCoursePdfHref("/api/finals/x/file/y#page=abc"), {
  course: "x",
  documentId: "y",
  page: null,
});
assert.equal(parseCoursePdfHref("/courses/pharmacokinetics"), null);
assert.equal(parseCoursePdfHref("javascript:alert(1)"), null);
assert.equal(parseCoursePdfHref(""), null);
assert.equal(parseCoursePdfHref(null), null);

assert.equal(formatCitationLabel("Lecture 5 · p. 12", 12), "Lecture 5 · p. 12");
assert.equal(formatCitationLabel("Lecture 5 (#page=12)", null), "Lecture 5 · p. 12");
assert.equal(formatCitationLabel("#page=19", null), "p. 19");
assert.equal(formatCitationLabel("", null), "Source");
assert.equal(formatCitationLabel("Lecture 5", 0), "Lecture 5");

// 2. Page clamping, stale totals, and roving tab navigation
assert.equal(clampPageNumber(99, 5), 5, "pages above the known total clamp to the last page");
assert.equal(clampPageNumber(3, 5), 3);
assert.equal(clampPageNumber(0, 5), 1, "pages below one clamp to the first page");
assert.equal(clampPageNumber(-3, 5), 1);
assert.equal(clampPageNumber(3.9, 5), 3, "fractional pages floor consistently");
assert.equal(clampPageNumber(Number.NaN, 5), 1, "invalid numeric pages fall back safely");
assert.equal(clampPageNumber(4, null), 4, "unknown totals preserve valid page jumps");
assert.equal(clampPageNumber(12_000, null), 9999, "unknown totals keep the existing safety cap");
assert.equal(clampPageNumber(2, 1), 1);
assert.equal(clampPageNumber(5, 0), 1);

const knownTotal = mergeDocumentTotal(null, "course::doc", 5);
assert.deepEqual(knownTotal, { key: "course::doc", total: 5 });
assert.equal(mergeDocumentTotal(knownTotal, "course::doc", 5), knownTotal, "same total is stable");
assert.deepEqual(
  mergeDocumentTotal(knownTotal, "course::doc", 9),
  { key: "course::doc", total: 9 },
  "same document reporting a new total replaces the stale total",
);
assert.equal(mergeDocumentTotal(knownTotal, "course::doc", 0), knownTotal, "invalid totals are ignored");
assert.deepEqual(mergeDocumentTotal(knownTotal, "course::other", 7), {
  key: "course::other",
  total: 7,
});

assert.equal(nextCitationTab("pdf", "ArrowRight"), "text");
assert.equal(nextCitationTab("text", "ArrowRight"), "pdf");
assert.equal(nextCitationTab("pdf", "ArrowLeft"), "text");
assert.equal(nextCitationTab("text", "ArrowLeft"), "pdf");
assert.equal(nextCitationTab("text", "Home"), "pdf");
assert.equal(nextCitationTab("pdf", "End"), "text");
assert.equal(nextCitationTab("pdf", "Tab"), null);
assert.equal(nextCitationTab("pdf", "Escape"), null);

// 2b. Desktop drawer width preset cycling and description
assert.deepEqual(
  DRAWER_WIDTH_PRESETS.map((preset) => preset.widthPct),
  [36, 48, 64],
  "drawer width presets match Compact (36%), Standard (48%), and Wide (64%)",
);
assert.equal(
  nextDrawerWidthPreset(DEFAULT_DRAWER_WIDTH_PCT).widthPct,
  64,
  "default Standard (48%) advances to Wide (64%)",
);
assert.equal(
  nextDrawerWidthPreset(36).widthPct,
  48,
  "Compact (36%) advances to Standard (48%)",
);
assert.equal(
  nextDrawerWidthPreset(48).widthPct,
  64,
  "Standard (48%) advances to Wide (64%)",
);
assert.equal(
  nextDrawerWidthPreset(64).widthPct,
  36,
  "Wide (64%) wraps back to Compact (36%)",
);
assert.equal(
  nextDrawerWidthPreset(35.8).widthPct,
  48,
  "floating-point values near Compact advance to Standard",
);
assert.equal(
  nextDrawerWidthPreset(48.3).widthPct,
  64,
  "floating-point values near Standard advance to Wide",
);
assert.equal(
  nextDrawerWidthPreset(63.7).widthPct,
  36,
  "floating-point values near Wide wrap to Compact",
);
assert.equal(
  nextDrawerWidthPreset(28).widthPct,
  36,
  "custom width below Compact advances to Compact (36%)",
);
assert.equal(
  nextDrawerWidthPreset(42).widthPct,
  48,
  "custom width between Compact and Standard advances to Standard (48%)",
);
assert.equal(
  nextDrawerWidthPreset(55).widthPct,
  64,
  "custom width between Standard and Wide advances to Wide (64%)",
);
assert.equal(
  nextDrawerWidthPreset(68).widthPct,
  36,
  "custom width above Wide wraps to Compact (36%)",
);
assert.equal(
  nextDrawerWidthPreset(Number.NaN).widthPct,
  64,
  "non-finite width falls back to default Standard and advances to Wide",
);
assert.equal(describeDrawerWidth(36), "Compact (36%)");
assert.equal(describeDrawerWidth(48.2), "Standard (48%)");
assert.equal(describeDrawerWidth(63.9), "Wide (64%)");
assert.equal(describeDrawerWidth(55.4), "Custom (55%)");
assert.equal(describeDrawerWidth(Number.NaN), "Standard (48%)");

// 3. Focus trap eligibility and boundary wrap when Page text is the active tab.
// This mirrors the PDF tab (tabIndex=-1, still matching button:not([disabled])) being excluded.
const baseControl: FocusableCandidate = {
  disabled: false,
  hidden: false,
  inert: false,
  tabIndex: 0,
  display: "inline-flex",
  visibility: "visible",
  hasLayout: true,
};
const pageTextActiveControls: Array<{ name: string; candidate: FocusableCandidate }> = [
  { name: "pdf-tab", candidate: { ...baseControl, tabIndex: -1 } },
  { name: "page-text-tab", candidate: { ...baseControl } },
  { name: "download", candidate: { ...baseControl } },
  { name: "open-in-new-tab", candidate: { ...baseControl } },
  { name: "close", candidate: { ...baseControl } },
  { name: "disabled-pager", candidate: { ...baseControl, disabled: true } },
  { name: "hidden-panel-control", candidate: { ...baseControl, hidden: true } },
  { name: "inert-background-control", candidate: { ...baseControl, inert: true } },
];
const pageTextActiveTrap = pageTextActiveControls
  .filter(({ candidate }) => isEligibleFocusable(candidate))
  .map(({ name }) => name);
assert.deepEqual(
  pageTextActiveTrap,
  ["page-text-tab", "download", "open-in-new-tab", "close"],
  "negative-tabIndex, disabled, hidden, and inert controls are excluded from the trap",
);
assert.equal(
  resolveNextTrapFocusIndex(0, pageTextActiveTrap.length, true),
  pageTextActiveTrap.length - 1,
  "Shift+Tab from the first active control wraps to the last control, never the inactive PDF tab",
);
assert.equal(
  resolveNextTrapFocusIndex(pageTextActiveTrap.length - 1, pageTextActiveTrap.length, false),
  0,
  "Tab from the last control wraps to the active Page text tab",
);
assert.equal(resolveNextTrapFocusIndex(1, pageTextActiveTrap.length, true), null);
assert.equal(resolveNextTrapFocusIndex(0, pageTextActiveTrap.length, false), null);
assert.equal(
  resolveNextTrapFocusIndex(pageTextActiveTrap.length, pageTextActiveTrap.length, true),
  pageTextActiveTrap.length - 1,
  "out-of-range focus wraps backward safely",
);

// 3b. Desktop Escape containment: drawer/resize-handle only, never workspace controls.
const makeContainer = (nodes: unknown[]) => ({
  contains(node: unknown) {
    return nodes.includes(node);
  },
});
const drawerSurface = { kind: "drawer-surface" };
const drawerButton = { kind: "drawer-button" };
const drawerBodyText = { kind: "drawer-body-text" };
const resizeSeparator = { kind: "resize-separator" };
const resizePill = { kind: "resize-pill" };
const workspaceInput = { kind: "workspace-input" };
const workspaceButton = { kind: "workspace-button" };
const drawerContainer = makeContainer([
  drawerSurface,
  drawerButton,
  drawerBodyText,
]);
const resizeContainer = makeContainer([
  resizeSeparator,
  resizePill,
]);

assert.equal(
  isDrawerEscapeFocus(drawerButton, drawerButton, drawerContainer, resizeContainer),
  true,
  "Escape closes when focus/event target is inside the drawer",
);
assert.equal(
  isDrawerEscapeFocus(null, drawerBodyText, drawerContainer, resizeContainer),
  true,
  "Escape still closes when active focus is non-focusable drawer body content",
);
assert.equal(
  isDrawerEscapeFocus(drawerSurface, drawerSurface, drawerContainer, resizeContainer),
  true,
  "Escape closes when focus is on the drawer container",
);
assert.equal(
  isDrawerEscapeFocus(resizeSeparator, resizeSeparator, drawerContainer, resizeContainer),
  true,
  "Escape closes when focus/event target is the resize separator",
);
assert.equal(
  isDrawerEscapeFocus(resizePill, workspaceInput, drawerContainer, resizeContainer),
  true,
  "Escape closes when the event target is inside the resize handle even if active focus is body/workspace",
);
assert.equal(
  isDrawerEscapeFocus(workspaceInput, workspaceInput, drawerContainer, resizeContainer),
  false,
  "Escape in a workspace input is not intercepted",
);
assert.equal(
  isDrawerEscapeFocus(workspaceButton, workspaceButton, drawerContainer, resizeContainer),
  false,
  "Escape on another workspace control is not intercepted",
);
assert.equal(
  isDrawerEscapeFocus(workspaceButton, null, drawerContainer, resizeContainer),
  false,
  "Escape without active focus in drawer/handle is not intercepted",
);

// 4. Pure PDF serving checks against a fake R2 bucket (no Worker/module hooks required).
type Stored = {
  headCalls: number;
  getCalls: number;
  objects: Map<string, Uint8Array>;
};

const stored: Stored = {
  headCalls: 0,
  getCalls: 0,
  objects: new Map(),
};

const mockBucket: PdfStorageBucket = {
  async head(key: string) {
    stored.headCalls += 1;
    const bytes = stored.objects.get(key);
    return bytes ? { key, size: bytes.byteLength } : null;
  },
  async get(key: string, options?: { range?: { offset: number; length: number } }) {
    stored.getCalls += 1;
    const bytes = stored.objects.get(key);
    if (!bytes) return null;
    const slice = options?.range
      ? bytes.slice(options.range.offset, options.range.offset + options.range.length)
      : bytes;
    return {
      size: bytes.byteLength,
      body: new Response(slice as BodyInit).body,
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    };
  },
  async put(key: string, value: Uint8Array) {
    stored.objects.set(key, new Uint8Array(value));
  },
};

const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // %PDF
const sha256 = createHash("sha256").update(bytes).digest("hex");
const document: Document = {
  id: "doc-1",
  title: "Lecture 1",
  file: "lecture 1.pdf",
  bytes: bytes.byteLength,
  sha256,
  pages: 5,
  group: "Slides",
  kind: "slide",
  relativePath: "lecture1.pdf",
};
const objectKey = pdfObjectKey("pharmacokinetics", document);
assert.equal(objectKey, `finals/pharmacokinetics/doc-1/${sha256}.pdf`);
const etag = `"${sha256}"`;
const missing = () =>
  Object.assign(new Error("This PDF isn’t available yet."), { status: 404 });
const isMissing = (error: unknown) =>
  error instanceof Error && "status" in error && error.status === 404;
const cacheControl = "private, max-age=86400, stale-while-revalidate=604800";

assert.equal(
  await verifyStoredPdfWithBucket(mockBucket, objectKey, document),
  false,
  "missing PDF fails verification",
);

// Missing R2 objects must return 404 even when a matching ETag/conditional + Range is sent.
stored.headCalls = 0;
stored.getCalls = 0;
await assert.rejects(
  () => servePdfFromBucket(mockBucket, objectKey, document, false, "bytes=1-2", etag, missing),
  isMissing,
  "304 must not mask a missing R2 object",
);
assert.equal(stored.headCalls, 1, "conditional request checks object existence");
assert.equal(stored.getCalls, 0, "missing conditional request does not fetch a body");

stored.headCalls = 0;
stored.getCalls = 0;
await assert.rejects(
  () => servePdfFromBucket(mockBucket, objectKey, document, false, null, null, missing),
  isMissing,
);
assert.equal(stored.getCalls, 1, "unconditional missing request reaches get and returns 404");

stored.objects.set(objectKey, bytes);
assert.equal(await verifyStoredPdfWithBucket(mockBucket, objectKey, document), true);

stored.headCalls = 0;
stored.getCalls = 0;
const notModified = await servePdfFromBucket(mockBucket, objectKey, document, false, null, etag, missing);
assert.equal(notModified.status, 304);
assert.equal(notModified.body, null);
assert.equal(notModified.headers.get("etag"), etag);
assert.equal(notModified.headers.get("cache-control"), cacheControl);
assert.equal(notModified.headers.get("x-content-type-options"), "nosniff");
assert.equal(stored.headCalls, 1);
assert.equal(stored.getCalls, 0);

// RFC 9110: If-None-Match takes precedence over Range for conditional GET.
stored.headCalls = 0;
stored.getCalls = 0;
const conditionalRange = await servePdfFromBucket(
  mockBucket,
  objectKey,
  document,
  false,
  "bytes=1-2",
  etag,
  missing,
);
assert.equal(conditionalRange.status, 304, "matching If-None-Match + Range returns 304");
assert.equal(conditionalRange.body, null);
assert.equal(conditionalRange.headers.get("etag"), etag);
assert.equal(conditionalRange.headers.get("cache-control"), cacheControl);
assert.equal(conditionalRange.headers.get("content-range"), null);
assert.equal(stored.headCalls, 1);
assert.equal(stored.getCalls, 0);

const wildcardConditionalRange = await servePdfFromBucket(
  mockBucket,
  objectKey,
  document,
  false,
  "bytes=1-2",
  "*",
  missing,
);
assert.equal(wildcardConditionalRange.status, 304, "wildcard If-None-Match + Range returns 304");

const nonMatchingRange = await servePdfFromBucket(
  mockBucket,
  objectKey,
  document,
  false,
  "bytes=1-2",
  `"different"`,
  missing,
);
assert.equal(nonMatchingRange.status, 206, "non-matching If-None-Match still honors Range");
assert.equal(nonMatchingRange.headers.get("content-range"), "bytes 1-2/4");
assert.equal(nonMatchingRange.headers.get("content-length"), "2");
assert.deepEqual(new Uint8Array(await nonMatchingRange.arrayBuffer()), bytes.slice(1, 3));

const weakNotModified = await servePdfFromBucket(
  mockBucket,
  objectKey,
  document,
  false,
  null,
  `W/${etag}`,
  missing,
);
assert.equal(weakNotModified.status, 304, "weak ETags still match for conditional GET");

const full = await servePdfFromBucket(mockBucket, objectKey, document, false, null, null, missing);
assert.equal(full.status, 200);
assert.equal(full.headers.get("content-type"), "application/pdf");
assert.equal(full.headers.get("accept-ranges"), "bytes");
assert.equal(full.headers.get("content-length"), "4");
assert.equal(full.headers.get("content-range"), null);
assert.equal(full.headers.get("etag"), etag);
assert.equal(full.headers.get("cache-control"), cacheControl);
assert.equal(
  full.headers.get("content-disposition"),
  "inline; filename*=UTF-8''lecture%201.pdf",
);
assert.deepEqual(new Uint8Array(await full.arrayBuffer()), bytes);

const partial = await servePdfFromBucket(mockBucket, objectKey, document, false, "bytes=1-2", null, missing);
assert.equal(partial.status, 206);
assert.equal(partial.headers.get("content-range"), "bytes 1-2/4");
assert.equal(partial.headers.get("content-length"), "2");
assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), bytes.slice(1, 3));

const suffix = await servePdfFromBucket(mockBucket, objectKey, document, false, "bytes=-2", null, missing);
assert.equal(suffix.status, 206);
assert.equal(suffix.headers.get("content-range"), "bytes 2-3/4");
assert.deepEqual(new Uint8Array(await suffix.arrayBuffer()), bytes.slice(2, 4));

const download = await servePdfFromBucket(mockBucket, objectKey, document, true, null, null, missing);
assert.equal(download.status, 200);
assert.match(download.headers.get("content-disposition") ?? "", /^attachment;/);

const unsatisfiable = await servePdfFromBucket(mockBucket, objectKey, document, false, "bytes=3-1", null, missing);
assert.equal(unsatisfiable.status, 416);
assert.equal(unsatisfiable.headers.get("content-range"), "bytes */4");
assert.equal(unsatisfiable.body, null);

const otherSha = createHash("sha256").update("not the same bytes").digest("hex");
const mismatchedDocument: Document = { ...document, sha256: otherSha };
stored.objects.set(pdfObjectKey("pharmacokinetics", mismatchedDocument), bytes);
assert.equal(
  await verifyStoredPdfWithBucket(mockBucket, pdfObjectKey("pharmacokinetics", mismatchedDocument), mismatchedDocument),
  false,
  "SHA mismatch is rejected by verifyStoredPdfWithBucket",
);

console.log(
  "Citation drawer checks passed: links, labels, page clamp/totals, tabs, focus trap, and PDF conditional/range responses.",
);
