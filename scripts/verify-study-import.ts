import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MAX_IMPORT_BODY_LENGTH,
  MAX_IMPORT_CARDS,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_TITLE_LENGTH,
  buildImportedCardItems,
  decodeCardText,
  detectDelimiter,
  normalizeCardFront,
  parseDelimitedRows,
  parseStudyCardImport,
  stripUtf8Bom,
  validateImportFileSize,
} from "../lib/finals/study-import";
import { formatCardsAnkiTsv, formatCardsCsv } from "../lib/finals/study-export";
import type { StudyItem } from "../lib/finals/study-items";
import { DEFAULT_CARD_EASE } from "../lib/finals/study-plan";

// 1. Delimiter auto-detection (tab, comma, semicolon)
assert.equal(
  detectDelimiter("Vancomycin loading dose\t25-30 mg/kg ABW\tPK-04\nSteady-state rule\t4 to 5 half-lives\tPK-02"),
  "\t",
  "must auto-detect tab delimiter",
);
assert.equal(
  detectDelimiter('Front,Back,Objectives\n"Loading dose, IV","25-30 mg/kg",PK-04\n"Steady state","4-5 half-lives",PK-02'),
  ",",
  "must auto-detect comma delimiter",
);
assert.equal(
  detectDelimiter("Front;Back;Objectives\nHalf-life;t1/2 = 0.693 / ke;PK-01\nClearance;CL = ke * Vd;PK-02"),
  ";",
  "must auto-detect semicolon delimiter",
);
assert.equal(
  detectDelimiter("\uFEFFFront\tBack\nPrompt\tAnswer"),
  "\t",
  "must strip UTF-8 BOM before detecting delimiter",
);

// 2. RFC 4180 quoted multi-line CSV cells, escaped quotes, CRLF, BOM, and blank lines
const multilineCsv =
  '\uFEFFFront,Back,Objectives\r\n' +
  '"What is vancomycin\'s ""loading"" dose?",' +
  '"25-30 mg/kg ABW\r\nfor serious MRSA infections\nCheck trough before 4th dose",' +
  '"PK-04; PK-05"\r\n' +
  '\r\n' +
  '   ,   ,   \r\n' +
  'Steady-state rule,"Reached in 4 to 5 half-lives",PK-02\r\n';

const parsedRows = parseDelimitedRows(multilineCsv, ",");
assert.equal(parsedRows.length, 3, "must skip blank lines and parse header + 2 data rows");
assert.deepEqual(parsedRows[0], ["Front", "Back", "Objectives"]);
assert.equal(parsedRows[1]?.[0], 'What is vancomycin\'s "loading" dose?');
assert.equal(
  parsedRows[1]?.[1],
  "25-30 mg/kg ABW\nfor serious MRSA infections\nCheck trough before 4th dose",
);

const parsedCsvResult = parseStudyCardImport(multilineCsv);
assert.equal(parsedCsvResult.delimiter, ",");
assert.equal(parsedCsvResult.hasHeader, true);
assert.equal(parsedCsvResult.readyCount, 2);
assert.equal(parsedCsvResult.rows[0]?.front, 'What is vancomycin\'s "loading" dose?');
assert.equal(
  parsedCsvResult.rows[0]?.back,
  "25-30 mg/kg ABW\nfor serious MRSA infections\nCheck trough before 4th dose",
);
assert.deepEqual(parsedCsvResult.rows[0]?.objectiveIds, ["PK-04", "PK-05"]);

// 3. <br> decoding and UTF-8 BOM helper
assert.equal(stripUtf8Bom("\uFEFFHello"), "Hello");
assert.equal(
  decodeCardText("Line 1<br>Line 2<br/>Line 3<BR />Line 4", 1000),
  "Line 1\nLine 2\nLine 3\nLine 4",
  "must decode <br>, <br/>, and <BR /> tags into newlines",
);

// 4. OUCOP export round-trips (Anki TSV & CSV)
const now = 1_760_000_000_000;
const exportedSourceCards: StudyItem[] = [
  {
    id: "card-orig-1",
    kind: "card",
    title: "Vancomycin loading dose",
    body: "25-30 mg/kg ABW\nMonitor trough prior to 4th dose",
    sources: [{ label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" }],
    objectiveIds: ["PK-04", "PK-05"],
    dueAt: now,
    updatedAt: now,
  },
  {
    id: "card-orig-2",
    kind: "card",
    title: "Creatinine clearance formula",
    body: "Cockcroft-Gault, using IBW or AdjBW",
    sources: [{ label: "PK Lecture 1 · p. 3", href: "/api/finals/pharmacokinetics/file/doc-1#page=3" }],
    objectiveIds: ["PK-01"],
    dueAt: now,
    updatedAt: now,
  },
];

const roundTripTsv = formatCardsAnkiTsv(exportedSourceCards);
const parsedTsvRoundTrip = parseStudyCardImport(roundTripTsv);
assert.equal(parsedTsvRoundTrip.delimiter, "\t");
assert.equal(parsedTsvRoundTrip.hasHeader, true);
assert.deepEqual(parsedTsvRoundTrip.mapping, { front: 0, back: 1, objectives: 3 });
assert.equal(parsedTsvRoundTrip.readyCount, 2);
assert.equal(parsedTsvRoundTrip.rows[0]?.front, "Vancomycin loading dose");
assert.equal(parsedTsvRoundTrip.rows[0]?.back, "25-30 mg/kg ABW\nMonitor trough prior to 4th dose");
assert.deepEqual(parsedTsvRoundTrip.rows[0]?.objectiveIds, ["PK-04", "PK-05"]);

const roundTripCsv = formatCardsCsv(exportedSourceCards);
const parsedCsvRoundTrip = parseStudyCardImport(roundTripCsv);
assert.equal(parsedCsvRoundTrip.delimiter, ",");
assert.equal(parsedCsvRoundTrip.hasHeader, true);
assert.deepEqual(parsedCsvRoundTrip.mapping, { front: 0, back: 1, objectives: 3 });
assert.equal(parsedCsvRoundTrip.readyCount, 2);
assert.equal(parsedCsvRoundTrip.rows[1]?.front, "Creatinine clearance formula");
assert.equal(parsedCsvRoundTrip.rows[1]?.back, "Cockcroft-Gault, using IBW or AdjBW");
assert.deepEqual(parsedCsvRoundTrip.rows[1]?.objectiveIds, ["PK-01"]);

// 5. Custom column mapping
const swappedText = "Tag\tAnswer\tPrompt\nPK-09\tFirst-order elimination\tConstant fraction eliminated per unit time";
const swappedParsed = parseStudyCardImport(swappedText, {
  delimiter: "\t",
  columnMapping: { front: 2, back: 1, objectives: 0 },
});
assert.equal(swappedParsed.readyCount, 1);
assert.equal(swappedParsed.rows[0]?.front, "Constant fraction eliminated per unit time");
assert.equal(swappedParsed.rows[0]?.back, "First-order elimination");
assert.deepEqual(swappedParsed.rows[0]?.objectiveIds, ["PK-09"]);

// 6. Duplicate-front detection (existing active cards + within-file duplicates + toggle)
assert.equal(normalizeCardFront("  Half-Life   Formula \n "), "half-life formula");
const existingCards: StudyItem[] = [
  {
    id: "card-existing-1",
    kind: "card",
    title: "Half-life formula",
    body: "t1/2 = 0.693 / ke",
    updatedAt: now,
  },
  {
    id: "card-suspended-1",
    kind: "card",
    title: "Suspended prompt",
    body: "Old answer",
    suspended: true,
    updatedAt: now,
  },
  {
    id: "card-deleted-1",
    kind: "card",
    title: "Deleted prompt",
    body: "Old answer",
    deleted: true,
    updatedAt: now,
  },
];

const dupInput = [
  "  HALF-LIFE   formula \t0.693 / ke\tPK-01",
  "Steady-state rule\t4 to 5 half-lives\tPK-02",
  "steady-state   rule\tDuplicate in same file\tPK-02",
  "Suspended prompt\tShould import because suspended is not active\tPK-03",
  "Deleted prompt\tShould import because deleted is not active\tPK-03",
].join("\n");

const dupSkipped = parseStudyCardImport(dupInput, {
  existingItems: existingCards,
  skipDuplicates: true,
});
assert.equal(dupSkipped.readyCount, 3, "must allow non-duplicate, suspended, and deleted fronts");
assert.equal(dupSkipped.duplicateCount, 2, "must count both existing and within-file duplicates");
assert.equal(dupSkipped.skippedDuplicateCount, 2);
assert.equal(dupSkipped.rows[0]?.status, "duplicate");
assert.equal(dupSkipped.rows[0]?.duplicateSource, "existing");
assert.equal(dupSkipped.rows[1]?.status, "ready");
assert.equal(dupSkipped.rows[2]?.status, "duplicate");
assert.equal(dupSkipped.rows[2]?.duplicateSource, "file");

const dupIncluded = parseStudyCardImport(dupInput, {
  existingItems: existingCards,
  skipDuplicates: false,
});
assert.equal(dupIncluded.readyCount, 5, "must include duplicates when skipDuplicates is false");
assert.equal(dupIncluded.duplicateCount, 2, "must still report duplicateCount when skipDuplicates is false");
assert.equal(dupIncluded.skippedDuplicateCount, 0);

// 7. Empty / malformed row rejection
const malformedInput = [
  "Valid front\tValid back\tPK-01",
  "Missing back only\t   \tPK-02",
  "Single column row without delimiter",
  "\tMissing front value\tPK-03",
].join("\n");
const malformedParsed = parseStudyCardImport(malformedInput, { delimiter: "\t" });
assert.equal(malformedParsed.readyCount, 1);
assert.equal(malformedParsed.invalidCount, 3);
assert.equal(malformedParsed.missingBackCount, 2);
assert.equal(malformedParsed.missingFrontCount, 1);
assert.equal(malformedParsed.rows[1]?.invalidReason, "missing-back");
assert.equal(malformedParsed.rows[2]?.invalidReason, "missing-back");
assert.equal(malformedParsed.rows[3]?.invalidReason, "missing-front");

// 8. Field length capping, objective sanitization, source omission, and StudyItem defaults
const longFront = "F".repeat(MAX_IMPORT_TITLE_LENGTH + 500);
const longBack = "B".repeat(MAX_IMPORT_BODY_LENGTH + 500);
const manyObjectives = Array.from({ length: 120 }, (_, i) => `OBJ-${i}`).join(" ");
const cappedParsed = parseStudyCardImport(
  `Front\tBack\tSources\tObjectives\n${longFront}\t${longBack}\thttps://evil.example/x\t${manyObjectives}`,
);
assert.equal(cappedParsed.readyCount, 1);
assert.equal(cappedParsed.rows[0]?.front.length, MAX_IMPORT_TITLE_LENGTH);
assert.equal(cappedParsed.rows[0]?.back.length, MAX_IMPORT_BODY_LENGTH);
assert.equal(cappedParsed.rows[0]?.objectiveIds.length, 100, "must cap objectiveIds via sanitizeObjectiveIds");

const builtItems = buildImportedCardItems(cappedParsed.importableRows, { now });
assert.equal(builtItems.length, 1);
const builtCard = builtItems[0]!;
assert.ok(builtCard.id.startsWith("card:"), "imported card ID must start with card:");
assert.equal(builtCard.kind, "card");
assert.equal(builtCard.title.length, MAX_IMPORT_TITLE_LENGTH);
assert.equal(builtCard.body.length, MAX_IMPORT_BODY_LENGTH);
assert.equal(builtCard.ease, DEFAULT_CARD_EASE);
assert.equal(builtCard.intervalDays, 0);
assert.equal(builtCard.streak, 0);
assert.equal(builtCard.lapses, 0);
assert.equal(builtCard.updatedAt, now);
assert.equal(builtCard.sources, undefined, "imported cards must omit unverified sources");
assert.equal(builtCard.objectiveIds?.length, 100);

// 9. File size validation (> 2 MB) & 500-card batch cap
assert.equal(validateImportFileSize(MAX_IMPORT_FILE_BYTES), null);
assert.ok(
  validateImportFileSize(MAX_IMPORT_FILE_BYTES + 1)?.includes("2 MB"),
  "must reject files over 2 MB",
);

const hugeBatchText = Array.from(
  { length: MAX_IMPORT_CARDS + 15 },
  (_, i) => `Card front ${i + 1}\tCard back ${i + 1}`,
).join("\n");
const hugeBatchParsed = parseStudyCardImport(hugeBatchText);
assert.equal(hugeBatchParsed.readyCount, MAX_IMPORT_CARDS + 15);
assert.equal(hugeBatchParsed.exceedsMaxCards, true);
assert.equal(hugeBatchParsed.importableRows.length, MAX_IMPORT_CARDS);
assert.equal(hugeBatchParsed.truncatedReadyCount, 15);
const hugeBuilt = buildImportedCardItems(hugeBatchParsed.importableRows, { now });
assert.equal(hugeBuilt.length, MAX_IMPORT_CARDS);
assert.equal(new Set(hugeBuilt.map((c) => c.id)).size, MAX_IMPORT_CARDS, "all imported card IDs must be unique");

// 10. Source invariants + StudyDesk SSR check
const root = process.cwd();
const useStudySource = fs.readFileSync(path.join(root, "components/finals/useStudy.ts"), "utf8");
assert.match(
  useStudySource,
  /function saveMany\(batch:StudyItem\[\]\):boolean/,
  "useStudy must implement saveMany(batch: StudyItem[]): boolean",
);
assert.match(
  useStudySource,
  /putMany\(entries\)/,
  "useStudy.saveMany must write all items in one IndexedDB transaction via putMany",
);

const styleStubHook = module.registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source: "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

let StudyDesk: typeof import("../components/finals/StudyDesk").default;
try {
  const mod = await import(pathToFileURL(path.join(root, "components/finals/StudyDesk.tsx")).href);
  StudyDesk = mod.default;
} finally {
  styleStubHook.deregister();
}

const deskHtml = renderToStaticMarkup(
  React.createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    study: {
      items: exportedSourceCards,
      itemsById: new Map(exportedSourceCards.map((c) => [c.id, c])),
      ready: true,
      retryableError: false,
      status: "Synced",
      syncRevision: 0,
      save: () => true,
      saveMany: () => true,
      patch: () => true,
      remove: () => true,
      retry: () => {},
    },
  }),
);
assert.ok(deskHtml.includes("Import cards"), "StudyDesk must render Import cards button");

const unreadyDeskHtml = renderToStaticMarkup(
  React.createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    study: {
      items: exportedSourceCards,
      itemsById: new Map(exportedSourceCards.map((c) => [c.id, c])),
      ready: false,
      retryableError: false,
      status: "Loading…",
      syncRevision: 0,
      save: () => false,
      saveMany: () => false,
      patch: () => false,
      remove: () => false,
      retry: () => {},
    },
  }),
);
assert.match(
  unreadyDeskHtml,
  /<button[^>]*disabled=""[^>]*>[\s\S]*?Import cards[\s\S]*?<\/button>/,
  "StudyDesk must disable Import cards when study storage is unready",
);

console.log("Study bulk flashcard import verification passed.");
