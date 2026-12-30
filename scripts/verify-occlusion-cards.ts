import assert from "node:assert/strict";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_OCCLUSION_PROMPT,
  MAX_OCCLUSION_MASKS,
  buildOcclusionCards,
  clampMaskGeometry,
  createDefaultMask,
  formatOcclusionCardBack,
  formatOcclusionCardFront,
  isValidOcclusionMask,
  isValidStudyOcclusion,
  moveOcclusionMask,
  normalizeRectFromPoints,
  resizeOcclusionMask,
} from "../lib/finals/occlusion";
import { formatCardsAnkiTsv, formatCardsCsv } from "../lib/finals/study-export";
import { findCourse } from "../lib/finals/catalog";
import type { OcclusionMask, StudyItem } from "../lib/finals/study-items";

const root = process.cwd();

// 1. Coordinate normalization across viewports/zooms
const rectSmall = normalizeRectFromPoints(50, 40, 150, 90, 500, 400);
const rectLarge = normalizeRectFromPoints(100, 80, 300, 180, 1000, 800);
assert.deepEqual(rectSmall, { x: 0.1, y: 0.1, w: 0.2, h: 0.125 });
assert.deepEqual(rectLarge, rectSmall, "normalized coords must be invariant to scale/zoom");

// Reverse-drag normalization (bottom-right to top-left)
const reverseDrag = normalizeRectFromPoints(300, 180, 100, 80, 1000, 800);
assert.deepEqual(reverseDrag, rectSmall);

// Tiny accidental click rejected
assert.equal(normalizeRectFromPoints(100, 100, 103, 102, 1000, 800), null);

// Clamping and keyboard move/resize bounds
const edgeMask: OcclusionMask = { id: "m1", x: 0.85, y: 0.9, w: 0.15, h: 0.1 };
assert.equal(isValidOcclusionMask(edgeMask), true);
const movedRight = moveOcclusionMask(edgeMask, 0.2, 0.2);
assert.equal(movedRight.x + movedRight.w <= 1, true);
assert.equal(movedRight.y + movedRight.h <= 1, true);
assert.equal(isValidOcclusionMask(movedRight), true);

const movedNeg = moveOcclusionMask(edgeMask, -5, -5);
assert.equal(movedNeg.x, 0);
assert.equal(movedNeg.y, 0);

const resizedOver = resizeOcclusionMask(edgeMask, 0.5, 0.5);
assert.equal(resizedOver.x + resizedOver.w <= 1, true);
assert.equal(resizedOver.y + resizedOver.h <= 1, true);

const clamped = clampMaskGeometry({ x: -0.2, y: 0.95, w: 0.5, h: 0.5 });
assert.equal(isValidOcclusionMask({ id: "c1", ...clamped }), true);

// 2. Multi-card generation (one StudyItem per mask, shared slide & mask array, distinct activeMaskId)
const pdaCourse = findCourse("principles-of-drug-action-ii");
assert.ok(pdaCourse && pdaCourse.data.documents.length > 0, "expected PDA II course documents");
const sampleDoc = pdaCourse.data.documents[0]!;
const now = 1_760_000_000_000;

const masks: OcclusionMask[] = [
  { id: "m1", x: 0.14, y: 0.18, w: 0.21, h: 0.14, label: "Acylamino side chain" },
  { id: "m2", x: 0.66, y: 0.2, w: 0.22, h: 0.14, label: "Beta-lactam carbonyl" },
  { id: "m3", x: 0.18, y: 0.68, w: 0.22, h: 0.14 },
];

const generated = buildOcclusionCards({
  course: "principles-of-drug-action-ii",
  documentId: sampleDoc.id,
  documentTitle: sampleDoc.title,
  page: 1,
  masks,
  prompt: "Identify the highlighted functional group",
  note: "Key beta-lactam SAR determinant",
  now,
  idFactory: (idx) => `card:occ:test-${idx + 1}`,
});

assert.equal(generated.length, 3, "must generate one card per mask");
assert.deepEqual(
  generated.map((c) => c.occlusion?.activeMaskId),
  ["m1", "m2", "m3"],
);
for (const card of generated) {
  assert.equal(card.kind, "card");
  assert.equal(card.title, "Identify the highlighted functional group");
  assert.ok(isValidStudyOcclusion(card.occlusion));
  assert.equal(card.occlusion?.documentId, sampleDoc.id);
  assert.equal(card.occlusion?.page, 1);
  assert.equal(card.occlusion?.mode, "hide_all_guess_one");
  assert.equal(card.occlusion?.masks.length, 3);
  assert.equal(card.sources?.length, 1);
  assert.ok(card.sources![0]!.href.includes(`/api/finals/principles-of-drug-action-ii/file/${encodeURIComponent(sampleDoc.id)}#page=1`));
}

// Payload size check for max 20 masks -> 20 cards must fit well under 500 KB
const twentyMasks = Array.from({ length: MAX_OCCLUSION_MASKS }, (_, i) => ({
  ...createDefaultMask(i, `m${i + 1}`),
  label: `Label ${i + 1}`,
}));
const twentyCards = buildOcclusionCards({
  course: "principles-of-drug-action-ii",
  documentId: sampleDoc.id,
  documentTitle: sampleDoc.title,
  page: 1,
  masks: twentyMasks,
  now,
});
const batchBytes = new TextEncoder().encode(JSON.stringify({ account: "student-1", items: twentyCards })).byteLength;
assert.ok(batchBytes < 500_000, `20-card occlusion batch (${batchBytes} bytes) must fit inside 500 KB limit`);

// 3. Export fallback for occlusion cards (CSV & Anki TSV)
const unlabeledOcclusionCard: StudyItem = {
  id: "card:occ:unlabeled",
  kind: "card",
  title: "",
  body: "",
  sources: [{ label: "Beta-Lactam SAR · p. 14", href: `/api/finals/principles-of-drug-action-ii/file/${sampleDoc.id}#page=14` }],
  occlusion: {
    documentId: sampleDoc.id,
    page: 14,
    mode: "hide_all_guess_one",
    activeMaskId: "m2",
    masks: [
      { id: "m1", x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
      { id: "m2", x: 0.5, y: 0.2, w: 0.2, h: 0.1 },
    ],
  },
  updatedAt: now,
};
assert.equal(formatOcclusionCardFront(unlabeledOcclusionCard), "Slide occlusion (Beta-Lactam SAR · p. 14)");
assert.equal(formatOcclusionCardBack(unlabeledOcclusionCard), "Slide occlusion · Mask 2 of 2 (Beta-Lactam SAR · p. 14)");

const exportedCsv = formatCardsCsv([generated[0]!, unlabeledOcclusionCard]);
assert.ok(exportedCsv.includes("Identify the highlighted functional group"));
assert.ok(exportedCsv.includes("Acylamino side chain"));
assert.ok(exportedCsv.includes("Slide occlusion · Mask 2 of 2 (Beta-Lactam SAR · p. 14)"));

const exportedTsv = formatCardsAnkiTsv([generated[0]!, unlabeledOcclusionCard]);
const tsvLines = exportedTsv.split("\n");
assert.equal(tsvLines.length, 3, "header + 2 occlusion cards");
for (const line of tsvLines.slice(1)) {
  assert.equal(line.split("\t").length, 4, "each TSV row must preserve 4 columns");
}

// 4. Server-side POST /api/finals/[course]/study route validation
let savedPayloads: string[] = [];
const routeHook = module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/app/account") return { url: "stub:account", shortCircuit: true };
    if (specifier === "@/lib/finals/db") return { url: "stub:finals-db", shortCircuit: true };
    if (specifier === "next/navigation") return { url: "stub:next-nav", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:account") {
      return {
        format: "module",
        source: `export async function getAccount() { return { userId: "student-occ-1" }; }\nexport async function getApiAccount() { return { userId: "student-occ-1" }; }`,
        shortCircuit: true,
      };
    }
    if (url === "stub:finals-db") {
      return {
        format: "module",
        source: `
          export class FinalsError extends Error {
            constructor(message, status = 400) { super(message); this.status = status; }
          }
          export function json(data, status = 200) {
            return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
          }
          export function errorResponse(err) {
            const status = err && typeof err === "object" && "status" in err ? err.status : 500;
            return json({ error: err instanceof Error ? err.message : "Error" }, status);
          }
          export async function requireApiUser() { return { userId: "student-occ-1" }; }
          export function db() {
            return {
              prepare(sql) {
                return {
                  bind(...args) { return { sql, args }; },
                };
              },
              async batch(stmts) {
                globalThis.__occlusionSavedPayloads?.push(...stmts.map(s => s.args[3]));
                return stmts.map(() => ({ meta: { changes: 1 } }));
              },
            };
          }
        `,
        shortCircuit: true,
      };
    }
    if (url === "stub:next-nav") {
      return {
        format: "module",
        source: `export const useRouter = () => ({ push() {}, replace() {}, prefetch() {}, back() {}, forward() {}, refresh() {} });`,
        shortCircuit: true,
      };
    }
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source: `export default new Proxy({}, { get: (_t, key) => String(key) });`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const importFromRoot = (relPath: string) =>
  import(pathToFileURL(path.join(root, relPath)).href);

try {
  savedPayloads = [];
  (globalThis as unknown as { __occlusionSavedPayloads: string[] }).__occlusionSavedPayloads = savedPayloads;

  const { POST } = await importFromRoot("app/api/finals/[course]/study/route.ts");
  const { OcclusionOverlay } = await importFromRoot("components/finals/OcclusionOverlay.tsx");
  const { default: StudyDesk } = await importFromRoot("components/finals/StudyDesk.tsx");

  const postStudy = async (items: unknown[]) =>
    POST(
      new Request("https://oucop-2029.test/api/finals/principles-of-drug-action-ii/study", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: "student-occ-1", items }),
      }),
      { params: Promise.resolve({ course: "principles-of-drug-action-ii" }) },
    );

  // Valid occlusion card accepted
  const okRes = await postStudy([generated[0]]);
  assert.equal(okRes.status, 200, "valid occlusion card must return HTTP 200");
  assert.equal(savedPayloads.length, 1);
  const stored = JSON.parse(savedPayloads[0]!) as StudyItem;
  assert.equal(stored.occlusion?.activeMaskId, "m1");
  assert.equal(stored.occlusion?.masks.length, 3);

  // Out-of-range x + w > 1 rejected (409/400)
  const badBoundsRes = await postStudy([
    {
      ...generated[0],
      occlusion: {
        ...generated[0]!.occlusion!,
        masks: [{ id: "m1", x: 0.8, y: 0.1, w: 0.3, h: 0.2 }],
      },
    },
  ]);
  assert.ok(badBoundsRes.status === 400 || badBoundsRes.status === 409, `expected 400/409, got ${badBoundsRes.status}`);

  // More than 20 masks rejected (409/400)
  const tooManyMasks = Array.from({ length: 21 }, (_, i) => createDefaultMask(i, `m${i + 1}`));
  const tooManyRes = await postStudy([
    {
      ...generated[0],
      occlusion: {
        ...generated[0]!.occlusion!,
        activeMaskId: "m1",
        masks: tooManyMasks,
      },
    },
  ]);
  assert.ok(tooManyRes.status === 400 || tooManyRes.status === 409, `expected 400/409 for >20 masks, got ${tooManyRes.status}`);

  // Unknown documentId rejected (400)
  const unknownDocRes = await postStudy([
    {
      ...generated[0],
      occlusion: {
        ...generated[0]!.occlusion!,
        documentId: "does-not-exist-doc-id",
      },
    },
  ]);
  assert.equal(unknownDocRes.status, 400, "unknown documentId must be rejected with HTTP 400");

  // Out-of-range page rejected (400)
  const badPageRes = await postStudy([
    {
      ...generated[0],
      occlusion: {
        ...generated[0]!.occlusion!,
        page: sampleDoc.pages + 50,
      },
    },
  ]);
  assert.equal(badPageRes.status, 400, "out-of-range page must be rejected with HTTP 400");

  // activeMaskId not in masks rejected
  const missingTargetRes = await postStudy([
    {
      ...generated[0],
      occlusion: {
        ...generated[0]!.occlusion!,
        activeMaskId: "nonexistent-mask",
      },
    },
  ]);
  assert.ok(missingTargetRes.status === 400 || missingTargetRes.status === 409);

  // Occlusion on non-card kind rejected
  const wrongKindRes = await postStudy([
    {
      ...generated[0],
      kind: "note",
    },
  ]);
  assert.ok(wrongKindRes.status === 400 || wrongKindRes.status === 409);

  // 5. SSR render checks for OcclusionOverlay and StudyDesk
  const hiddenHtml = renderToStaticMarkup(
    React.createElement(OcclusionOverlay, {
      mode: "review",
      masks,
      activeMaskId: "m1",
      revealed: false,
    }),
  );
  assert.ok(hiddenHtml.includes('data-mask-id="m1"'));
  assert.ok(hiddenHtml.includes('data-mask-target="true"'));
  assert.ok(hiddenHtml.includes('data-mask-revealed="false"'));
  assert.ok(hiddenHtml.includes(">Target<"));

  const revealedHtml = renderToStaticMarkup(
    React.createElement(OcclusionOverlay, {
      mode: "review",
      masks,
      activeMaskId: "m1",
      revealed: true,
    }),
  );
  assert.ok(revealedHtml.includes('data-mask-revealed="true"'));
  assert.equal(revealedHtml.includes(">Target<"), false, "Target tag should clear when revealed");

  const ssrCard = { ...generated[0]!, dueAt: 0 };
  const deskHtml = renderToStaticMarkup(
    React.createElement(StudyDesk, {
      course: "principles-of-drug-action-ii",
      coverage: [],
      misses: [],
      documents: [{ id: sampleDoc.id, title: sampleDoc.title, pages: sampleDoc.pages, group: sampleDoc.group, kind: sampleDoc.kind }],
      study: {
        items: [ssrCard],
        itemsById: new Map([[ssrCard.id, ssrCard]]),
        save: () => true,
        saveMany: () => true,
        patch: () => true,
        remove: () => true,
        status: "Saved on this device",
        ready: true,
        retryableError: false,
        retry: () => {},
        syncRevision: 0,
      },
    }),
  );
  assert.ok(deskHtml.includes("Identify the highlighted functional group"));
  assert.ok(deskHtml.includes('data-occlusion-stage="true"'));
  assert.ok(deskHtml.includes("Reveal answer"));
  assert.ok(DEFAULT_OCCLUSION_PROMPT.length > 0);
} finally {
  routeHook.deregister();
  delete (globalThis as unknown as { __occlusionSavedPayloads?: string[] }).__occlusionSavedPayloads;
}

console.log("Occlusion cards verification passed (geometry, card generation, 500 KB bound, API validation, export fallback, SSR review stage).");
