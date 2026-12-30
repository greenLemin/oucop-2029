import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
  extractPdfLoadError,
  extractHighlightQuery,
  findHighlightRanges,
  formatHighlightMatchLabel,
  isDrawerEscapeFocus,
  mergeDocumentTotal,
  nextCitationTab,
  nextDrawerWidthPreset,
  resolvePageInputValue,
} from "../lib/finals/citation-navigation";
import {
  DEFAULT_PAGE_TEXT_CACHE_LIMIT,
  DEFAULT_PDF_DOCUMENT_CACHE_LIMIT,
  LruCache,
  PdfDocumentCache,
  shouldFetchPageText,
  type DisposablePdfDocument,
} from "../lib/finals/citation-cache";
import {
  EXAM_SHORTCUT_BLOCK_SELECTOR,
  isExamShortcutBlockedTarget,
} from "../lib/finals/exam-shortcuts";
import { mapPdfLoadError } from "../lib/finals/pdf-client-loader";
import { parseCoursePdfHref, sourceLink } from "../lib/finals/links";
import {
  canonicalQuote,
  foldCanonicalPunctuation,
  quoteMatchesSource,
} from "../lib/finals/source-quote";
import {
  importPdfWithBucket,
  listCourseObjectKeysWithBucket,
  pdfObjectKey,
  servePdfFromBucket,
  verifyStoredPdfWithBucket,
  type PdfStorageBucket,
  type PdfStoragePutOptions,
} from "../lib/finals/pdf-serving";
import {
  normalizePuaSymbols,
  PUA_CODEPOINT_RE,
  sanitizeDisplaySnippet,
} from "../lib/finals/pua-symbols";
import {
  buildPdfBookmarkItem,
  buildPdfClipItem,
  countBookmarksByDocument,
  isClippedPdfNote,
  listPdfBookmarks,
  parsePdfBookmark,
  pdfBookmarkId,
} from "../lib/finals/pdf-study";
import { MAX_STUDY_BODY_LENGTH, MAX_STUDY_ID_LENGTH } from "../lib/finals/rationale-clip";
import { countStudyDeskBadge, safeStudyLink, type StudyItem } from "../lib/finals/study-items";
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

// 1b. Highlight query extraction from cited excerpts
assert.equal(extractHighlightQuery(undefined), undefined);
assert.equal(extractHighlightQuery("   "), undefined);
assert.equal(extractHighlightQuery("A"), undefined);
assert.equal(
  extractHighlightQuery("...Renal clearance depends on GFR and tubular secretion..."),
  "Renal clearance depends on GFR and tubular secretion",
);
assert.equal(
  extractHighlightQuery("Note: Half-life (t1/2) = 0.693 / ke. Doubling the dose does not change half-life."),
  "Note: Half-life (t1/2) = 0.693 / ke",
  "preserves decimal numbers while splitting on sentence boundaries",
);
assert.equal(
  extractHighlightQuery("Step 1. Administer loading dose to reach target plasma concentration immediately."),
  "Administer loading dose to reach target plasma concentration immediately",
  "skips short lead-in clause and keeps clause up to 72 chars",
);
assert.equal(
  extractHighlightQuery(
    "“First-order elimination means a constant fraction of drug is eliminated per unit time, independent of plasma concentration.”",
  ),
  "First-order elimination means a constant fraction of drug is eliminated",
  "trims >72 char clause cleanly on a word boundary",
);
assert.equal(
  extractHighlightQuery("• Bioavailability (F) = AUC_po / AUC_iv; complete absorption gives F = 1."),
  "Bioavailability (F) = AUC_po / AUC_iv",
);

// 1c. Normalized highlight range matching against raw page text
{
  const multiline = "Renal clearance\ndepends on\r\n  GFR   and\ttubular secretion.";
  const ranges = findHighlightRanges(
    multiline,
    "Renal clearance depends on GFR and tubular secretion",
  );
  assert.deepEqual(
    ranges.map((r) => multiline.slice(r.start, r.end)),
    ["Renal clearance\ndepends on\r\n  GFR   and\ttubular secretion"],
    "matches across line breaks, repeated spaces, and tabs while preserving raw slice",
  );

  const piped = "Drug | Route | Half-life\nDigoxin   |   PO  ||  36 hr";
  const pipeRanges = findHighlightRanges(piped, "Digoxin PO 36 hr");
  assert.deepEqual(
    pipeRanges.map((r) => piped.slice(r.start, r.end)),
    ["Digoxin   |   PO  ||  36 hr"],
    "matches across table pipe separators without stripping raw pipes",
  );

  const fullwidthPiped = "Dose｜Route\n500 mg｜IV";
  const fullwidthRanges = findHighlightRanges(fullwidthPiped, "500 mg IV");
  assert.deepEqual(
    fullwidthRanges.map((r) => fullwidthPiped.slice(r.start, r.end)),
    ["500 mg｜IV"],
    "NFKC-normalizes fullwidth pipes as separators",
  );

  const ligatureText = "First-pass effect reduces bioavailable ﬁltration and ﬀ/ﬃ peaks (t½ = 2 h).";
  const ligatureRanges = findHighlightRanges(
    ligatureText,
    "bioavailable filtration and ff/ffi peaks",
  );
  assert.deepEqual(
    ligatureRanges.map((r) => ligatureText.slice(r.start, r.end)),
    ["bioavailable ﬁltration and ﬀ/ﬃ peaks"],
    "matches NFKC ligatures and expands to full raw character spans",
  );

  // Partial match inside an NFKC ligature never splits the raw character.
  const partialLigatureRanges = findHighlightRanges("ﬁle", "ile");
  assert.deepEqual(partialLigatureRanges, [{ start: 0, end: 3 }]);
  assert.equal("ﬁle".slice(partialLigatureRanges[0].start, partialLigatureRanges[0].end), "ﬁle");

  // UTF-16 surrogate pairs stay intact when matching adjacent or containing text.
  const surrogateText = "🧬  Alpha\nBeta 🧬  alpha   beta";
  const surrogateRanges = findHighlightRanges(surrogateText, "alpha beta");
  assert.deepEqual(
    surrogateRanges.map((r) => surrogateText.slice(r.start, r.end)),
    ["Alpha\nBeta", "alpha   beta"],
    "finds multiple non-overlapping case-insensitive matches around surrogate pairs",
  );
  const emojiMatch = findHighlightRanges(surrogateText, "🧬 alpha");
  assert.deepEqual(
    emojiMatch.map((r) => surrogateText.slice(r.start, r.end)),
    ["🧬  Alpha", "🧬  alpha"],
    "matches surrogate pairs cleanly without splitting UTF-16 code units",
  );

  // Non-matching, empty, whitespace/pipe-only, and too-short queries return no ranges.
  assert.deepEqual(findHighlightRanges(multiline, undefined), []);
  assert.deepEqual(findHighlightRanges(multiline, null), []);
  assert.deepEqual(findHighlightRanges(multiline, ""), []);
  assert.deepEqual(findHighlightRanges(multiline, "   |   "), []);
  assert.deepEqual(findHighlightRanges(multiline, "a"), []);
  assert.deepEqual(findHighlightRanges(multiline, "not present on this slide"), []);
  assert.deepEqual(findHighlightRanges("", "clearance"), []);
}

// 1d. Canonical punctuation folding and line-wrap hyphen parity with quoteMatchesSource
{
  const assertValidRanges = (source: string, ranges: ReturnType<typeof findHighlightRanges>) => {
    for (let i = 0; i < ranges.length; i += 1) {
      const range = ranges[i];
      assert.ok(
        range.start >= 0 && range.end > range.start && range.end <= source.length,
        `range [${range.start}, ${range.end}) is within bounds`,
      );
      if (i > 0) {
        assert.ok(
          range.start >= ranges[i - 1].end,
          "returned highlight ranges are sorted and non-overlapping",
        );
      }
      // Never split a UTF-16 surrogate pair at start or end boundaries.
      if (range.start > 0) {
        const code = source.charCodeAt(range.start);
        assert.ok(code < 0xdc00 || code > 0xdfff, "range.start does not split a surrogate pair");
      }
      if (range.end < source.length) {
        const code = source.charCodeAt(range.end);
        assert.ok(code < 0xdc00 || code > 0xdfff, "range.end does not split a surrogate pair");
      }
    }
  };

  // Shared punctuation folding helper matches canonicalQuote contract.
  assert.equal(
    foldCanonicalPunctuation("‘Single’ “Double” – — − 1⁄2"),
    "'Single' \"Double\" - - - 1/2",
  );
  assert.equal(
    canonicalQuote("Patient’s “first-line” — 500–1000mg with ½-strength"),
    'Patient\'s "first-line" - 500-1000mg with 1/2-strength',
  );

  // Punctuation folding parity: curly quotes, Unicode dashes, minus, vulgar fractions.
  const typographicSource =
    "Patient’s “first-line” regimen – dose 500–1000mg — change −25% with ½-strength saline (pH ≤ 7.4, 10 µL).";
  const asciiQuery =
    'Patient\'s "first-line" regimen - dose 500-1000mg - change -25% with 1/2-strength saline (pH ≤ 7.4, 10 µL).';
  assert.equal(quoteMatchesSource(typographicSource, asciiQuery, { caseInsensitive: true }), true);
  const typographicRanges = findHighlightRanges(typographicSource, asciiQuery);
  assertValidRanges(typographicSource, typographicRanges);
  assert.deepEqual(
    typographicRanges.map((r) => typographicSource.slice(r.start, r.end)),
    [typographicSource],
    "ASCII query highlights raw typographic source without mutating punctuation",
  );

  // Reverse direction: typographic query against ASCII source and fraction slash U+2044.
  const asciiSource = "Administer 1/2 tablet daily at -5 C with 'loading' \"dose\".";
  const typographicQuery = "Administer ½ tablet daily at −5 C with ‘loading’ “dose”.";
  assert.equal(quoteMatchesSource(asciiSource, typographicQuery, { caseInsensitive: true }), true);
  const reverseRanges = findHighlightRanges(asciiSource, typographicQuery);
  assertValidRanges(asciiSource, reverseRanges);
  assert.deepEqual(
    reverseRanges.map((r) => asciiSource.slice(r.start, r.end)),
    [asciiSource],
  );

  const fractionSource = "Dilute to ½-strength (or 1⁄2-strength) before infusion.";
  const fractionRanges = findHighlightRanges(fractionSource, "1/2-strength");
  assertValidRanges(fractionSource, fractionRanges);
  assert.deepEqual(
    fractionRanges.map((r) => fractionSource.slice(r.start, r.end)),
    ["½-strength", "1⁄2-strength"],
    "vulgar fraction and U+2044 fraction slash both highlight for ASCII 1/2 query",
  );

  // Raw line-wrap hyphens rejoined to both empty string and ASCII hyphen.
  const rawWrapped =
    "Review meta-\nanalyses for vancomycin-mechanism-of-\r\n  action and give as a 1–\nhour infusion.";
  for (const [query, expectedSlice] of [
    ["metaanalyses", "meta-\nanalyses"],
    ["meta-analyses", "meta-\nanalyses"],
    ["vancomycin-mechanism-ofaction", "vancomycin-mechanism-of-\r\n  action"],
    ["vancomycin-mechanism-of-action", "vancomycin-mechanism-of-\r\n  action"],
    ["give as a 1-hour infusion", "give as a 1–\nhour infusion"],
    ["give as a 1- hour infusion", "give as a 1–\nhour infusion"],
  ] as const) {
    assert.equal(
      quoteMatchesSource(rawWrapped, query, { caseInsensitive: true }),
      true,
      `quoteMatchesSource accepts wrapped query: ${query}`,
    );
    const wrappedRanges = findHighlightRanges(rawWrapped, query);
    assertValidRanges(rawWrapped, wrappedRanges);
    assert.deepEqual(
      wrappedRanges.map((r) => rawWrapped.slice(r.start, r.end)),
      [expectedSlice],
      `findHighlightRanges highlights exact raw wrapped span for: ${query}`,
    );
  }

  // Compacted hyphen-space parity (both source-side and query-side).
  const compactedSource = "Give as a 1- hour infusion for vancomycin-mechanism-of- action.";
  for (const [query, expectedSlice] of [
    ["give as a 1-hour infusion", "Give as a 1- hour infusion"],
    ["vancomycin-mechanism-ofaction", "vancomycin-mechanism-of- action"],
  ] as const) {
    assert.equal(quoteMatchesSource(compactedSource, query, { caseInsensitive: true }), true);
    const compactRanges = findHighlightRanges(compactedSource, query);
    assertValidRanges(compactedSource, compactRanges);
    assert.deepEqual(
      compactRanges.map((r) => compactedSource.slice(r.start, r.end)),
      [expectedSlice],
    );
  }

  const hyphenatedSource = "Give as a 1-hour infusion to reduce reactions.";
  assert.equal(
    quoteMatchesSource(hyphenatedSource, "give as a 1- hour infusion", { caseInsensitive: true }),
    true,
  );
  const queryCompactedRanges = findHighlightRanges(hyphenatedSource, "give as a 1- hour infusion");
  assertValidRanges(hyphenatedSource, queryCompactedRanges);
  assert.deepEqual(
    queryCompactedRanges.map((r) => hyphenatedSource.slice(r.start, r.end)),
    ["Give as a 1-hour infusion"],
  );

  // Negative parity: spaced dash is NOT bridged as a compacted line-wrap hyphen.
  const spacedDashSource = "Phase I - clinical trials evaluate safety.";
  assert.equal(
    quoteMatchesSource(spacedDashSource, "Phase I clinical trials", { caseInsensitive: true }),
    false,
  );
  assert.deepEqual(findHighlightRanges(spacedDashSource, "Phase I clinical trials"), []);
  assert.equal(
    quoteMatchesSource(spacedDashSource, "Phase I -clinical trials", { caseInsensitive: true }),
    false,
  );
  assert.deepEqual(findHighlightRanges(spacedDashSource, "Phase I -clinical trials"), []);

  // Corpus regressions from data/pharmacokinetics.json (l1-handout pages 21 & 30).
  const pkBank = JSON.parse(
    readFileSync(new URL("../data/pharmacokinetics.json", import.meta.url), "utf8"),
  ) as { pages: Array<{ documentId: string; page: number; text: string }> };
  const page30 = pkBank.pages.find((p) => p.documentId === "l1-handout" && p.page === 30);
  const page21 = pkBank.pages.find((p) => p.documentId === "l1-handout" && p.page === 21);
  assert.ok(page30 && page21, "l1-handout pages 21 and 30 exist in data/pharmacokinetics.json");

  const page30Query = "Bayesian-derived Dose Selection/Monitoring • Bayes' Theorem";
  assert.equal(quoteMatchesSource(page30.text, page30Query, { caseInsensitive: true }), true);
  const page30Ranges = findHighlightRanges(page30.text, page30Query);
  assertValidRanges(page30.text, page30Ranges);
  assert.deepEqual(
    page30Ranges.map((r) => page30.text.slice(r.start, r.end)),
    ["Bayesian-derived Dose Selection/Monitoring\n• Bayes’ Theorem"],
    "l1-handout page 30 highlights curly apostrophe across newline",
  );

  const page21Query = "with Ctrough of 15-20mg/L will have AUC";
  assert.equal(quoteMatchesSource(page21.text, page21Query, { caseInsensitive: true }), true);
  const page21Ranges = findHighlightRanges(page21.text, page21Query);
  assertValidRanges(page21.text, page21Ranges);
  assert.deepEqual(
    page21Ranges.map((r) => page21.text.slice(r.start, r.end)),
    ["with Ctrough of 15-\n20mg/L will have AUC"],
    "l1-handout page 21 highlights line-wrapped dose range 15-\\n20mg/L",
  );

  // Numeric range negative parity: soft-wrap stripping never merges digits across hyphens.
  for (const numericSource of [
    page21.text,
    "Most patients (>90%) with Ctrough of 15- 20mg/L will have AUC >400mg*hr/L.",
  ]) {
    assert.equal(
      quoteMatchesSource(numericSource, "Ctrough of 1520mg/L", { caseInsensitive: true }),
      false,
    );
    assert.deepEqual(findHighlightRanges(numericSource, "Ctrough of 1520mg/L"), []);
  }

  // Corpus regression from data/pharmacy-practice-iii.json (l5-beers-criteria-2023 page 3):
  // mixed soft word-wrap hyphen ("obser-\nvational") and compound hyphen ("meta-\nanalyses").
  const pp3Bank = JSON.parse(
    readFileSync(new URL("../data/pharmacy-practice-iii.json", import.meta.url), "utf8"),
  ) as { pages: Array<{ documentId: string; page: number; text: string }> };
  const beersPage3 = pp3Bank.pages.find(
    (p) => p.documentId === "l5-beers-criteria-2023" && p.page === 3,
  );
  assert.ok(beersPage3, "l5-beers-criteria-2023 page 3 exists in data/pharmacy-practice-iii.json");
  const beersPage3Query = "observational studies, and systematic reviews and meta-analyses";
  assert.equal(
    quoteMatchesSource(beersPage3.text, beersPage3Query, { caseInsensitive: true }),
    true,
  );
  const beersPage3Ranges = findHighlightRanges(beersPage3.text, beersPage3Query);
  assertValidRanges(beersPage3.text, beersPage3Ranges);
  assert.deepEqual(
    beersPage3Ranges.map((r) => beersPage3.text.slice(r.start, r.end)),
    ["obser-\nvational studies, and systematic reviews and meta-\nanalyses"],
    "l5-beers-criteria-2023 page 3 highlights mixed soft-wrap and compound hyphens",
  );

  // Corpus & synthetic highlight parity for vulgar fractions adjacent to digits and super/subscripts
  const l6Page39 = pkBank.pages.find((p) => p.documentId === "l6-slides" && p.page === 39);
  const kidsPage5 = pp3Bank.pages.find(
    (p) => p.documentId === "l5-kids-beers-assignment" && p.page === 5,
  );
  assert.ok(l6Page39, "l6-slides page 39 exists in data/pharmacokinetics.json");
  assert.ok(kidsPage5, "l5-kids-beers-assignment page 5 exists in data/pharmacy-practice-iii.json");

  const d5Query = "D5½NS 20 mL/hr IV";
  assert.equal(quoteMatchesSource(l6Page39.text, d5Query, { caseInsensitive: true }), true);
  const d5Ranges = findHighlightRanges(l6Page39.text, d5Query);
  assertValidRanges(l6Page39.text, d5Ranges);
  assert.deepEqual(
    d5Ranges.map((r) => l6Page39.text.slice(r.start, r.end)),
    ["D5½NS 20 mL/hr IV"],
    "l6-slides page 39 highlights verbatim D5½NS",
  );
  assert.equal(quoteMatchesSource(l6Page39.text, "D51/2NS 20 mL/hr IV", { caseInsensitive: true }), false);
  assert.deepEqual(findHighlightRanges(l6Page39.text, "D51/2NS 20 mL/hr IV"), []);
  assert.deepEqual(findHighlightRanges(l6Page39.text, "D51⁄2NS 20 mL/hr IV"), []);

  const egfrQuery = "eGFR 48 mL/min/1.73 m²";
  assert.equal(quoteMatchesSource(kidsPage5.text, egfrQuery, { caseInsensitive: true }), true);
  const egfrRanges = findHighlightRanges(kidsPage5.text, egfrQuery);
  assertValidRanges(kidsPage5.text, egfrRanges);
  assert.deepEqual(
    egfrRanges.map((r) => kidsPage5.text.slice(r.start, r.end)),
    ["eGFR 48 mL/min/1.73 m²"],
    "l5-kids-beers-assignment page 5 highlights verbatim 1.73 m²",
  );
  assert.equal(
    quoteMatchesSource(kidsPage5.text, "eGFR 48 mL/min/1.73 m2", { caseInsensitive: true }),
    false,
  );
  assert.deepEqual(findHighlightRanges(kidsPage5.text, "eGFR 48 mL/min/1.73 m2"), []);

  const superscriptSource =
    "Administer 10 µL of ½-strength solution when 𝐶max is 10² to 10⁻³ at 0.5 h⁻¹.";
  const mathItalicRanges = findHighlightRanges(
    superscriptSource,
    "10 μL of 1/2-strength solution when Cmax is 10² to 10⁻³ at 0.5 h⁻¹",
  );
  assertValidRanges(superscriptSource, mathItalicRanges);
  assert.deepEqual(
    mathItalicRanges.map((r) => superscriptSource.slice(r.start, r.end)),
    ["10 µL of ½-strength solution when 𝐶max is 10² to 10⁻³ at 0.5 h⁻¹"],
    "highlights micro sign, standalone fraction, math italic surrogate pair, and exact superscripts",
  );
  for (const alteredSuperscript of ["102 to 10⁻³", "10² to 10-3", "0.5 h-1"]) {
    assert.equal(
      quoteMatchesSource(superscriptSource, alteredSuperscript, { caseInsensitive: true }),
      false,
    );
    assert.deepEqual(findHighlightRanges(superscriptSource, alteredSuperscript), []);
  }

  // Suspended-hyphen negative & positive parity (raw and single-line compacted).
  const suspendedSingleLine = "Compare short- and long-acting agents in middle- to late-stage disease.";
  const suspendedMultiline = "Compare short- and long-\nacting agents in middle- to late-\nstage disease.";
  for (const source of [suspendedSingleLine, suspendedMultiline]) {
    for (const badQuery of ["shortand long-acting", "middleto late-stage"]) {
      assert.equal(
        quoteMatchesSource(source, badQuery, { caseInsensitive: true }),
        false,
        `quoteMatchesSource rejects suspended-hyphen merge: ${badQuery}`,
      );
      assert.deepEqual(
        findHighlightRanges(source, badQuery),
        [],
        `findHighlightRanges rejects suspended-hyphen merge: ${badQuery}`,
      );
    }
    for (const goodQuery of ["short- and long-acting", "middle- to late-stage"]) {
      assert.equal(
        quoteMatchesSource(source, goodQuery, { caseInsensitive: true }),
        true,
        `quoteMatchesSource accepts suspended-hyphen query: ${goodQuery}`,
      );
      const goodRanges = findHighlightRanges(source, goodQuery);
      assertValidRanges(source, goodRanges);
      assert.equal(
        goodRanges.length,
        1,
        `findHighlightRanges highlights suspended-hyphen query: ${goodQuery}`,
      );
    }
  }

  // Regex metacharacters in wrapped text and query stay escaped.
  const metacharWrapped =
    "Target [15-\n20mg/L] (AUC >400mg*hr/L) + $1.00? obser-\nvational^2 and obser-\nvational^2.";
  const metacharQuery = "Target [15-20mg/L] (AUC >400mg*hr/L) + $1.00? observational^2";
  assert.equal(quoteMatchesSource(metacharWrapped, metacharQuery, { caseInsensitive: true }), true);
  const metacharRanges = findHighlightRanges(metacharWrapped, metacharQuery);
  assertValidRanges(metacharWrapped, metacharRanges);
  assert.deepEqual(
    metacharRanges.map((r) => metacharWrapped.slice(r.start, r.end)),
    ["Target [15-\n20mg/L] (AUC >400mg*hr/L) + $1.00? obser-\nvational^2"],
    "regex metacharacters match literally across line wraps",
  );
  assert.deepEqual(
    findHighlightRanges(metacharWrapped, "observational^2").map((r) =>
      metacharWrapped.slice(r.start, r.end),
    ),
    ["obser-\nvational^2", "obser-\nvational^2"],
    "global per-boundary regex finds all non-overlapping matches",
  );

  // Literal \uE000 characters in raw text or query never shift UTF-16 offsets or split surrogate pairs.
  const sentinelRawMultiline = "🧬 obser-\nvational\uE000 meta-\nanalyses 🧬";
  assert.equal(
    quoteMatchesSource(sentinelRawMultiline, "🧬 observational meta-analyses 🧬", {
      caseInsensitive: true,
    }),
    true,
  );
  const sentinelRawRanges = findHighlightRanges(
    sentinelRawMultiline,
    "🧬 observational meta-analyses 🧬",
  );
  assertValidRanges(sentinelRawMultiline, sentinelRawRanges);
  assert.deepEqual(
    sentinelRawRanges.map((r) => sentinelRawMultiline.slice(r.start, r.end)),
    [sentinelRawMultiline],
    "literal \\uE000 in multiline raw text does not shift raw offsets or split surrogate pairs",
  );

  const sentinelRawCompacted = "🧬 obser- vational\uE000 meta- analyses 🧬";
  assert.equal(
    quoteMatchesSource(sentinelRawCompacted, "🧬 observational meta-analyses 🧬", {
      caseInsensitive: true,
    }),
    true,
  );
  const sentinelCompactedRanges = findHighlightRanges(
    sentinelRawCompacted,
    "🧬 observational meta-analyses 🧬",
  );
  assertValidRanges(sentinelRawCompacted, sentinelCompactedRanges);
  assert.deepEqual(
    sentinelCompactedRanges.map((r) => sentinelRawCompacted.slice(r.start, r.end)),
    [sentinelRawCompacted],
    "literal \\uE000 in compacted raw text does not shift raw offsets or split surrogate pairs",
  );

  const sentinelQueryRanges = findHighlightRanges(
    "obser-\nvational meta-\nanalyses",
    "observational\uE000 meta-analyses",
  );
  assertValidRanges("obser-\nvational meta-\nanalyses", sentinelQueryRanges);
  assert.deepEqual(
    sentinelQueryRanges.map((r) => "obser-\nvational meta-\nanalyses".slice(r.start, r.end)),
    ["obser-\nvational meta-\nanalyses"],
    "literal \\uE000 in query is stripped before per-boundary wrap matching",
  );

  // Queries that become empty or too short after stripping \uE000 return no ranges.
  assert.deepEqual(findHighlightRanges("obser-\nvational", "\uE000\uE000"), []);
  assert.deepEqual(findHighlightRanges("obser-\nvational", "\uE000a"), []);
}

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

// 2c. Page input state is keyed by openNonce so typed input never leaks across opens.
assert.equal(
  resolvePageInputValue({ nonce: 2, page: 4, value: "99" }, 2, 4),
  "99",
  "typed page input is preserved within the same open and page",
);
assert.equal(
  resolvePageInputValue({ nonce: 1, page: 4, value: "99" }, 2, 4),
  "4",
  "stale typed page input from a previous open is reset even on the same page",
);
assert.equal(
  resolvePageInputValue({ nonce: 2, page: 3, value: "99" }, 2, 4),
  "4",
  "typed page input is reset when navigation changes the page",
);
assert.equal(
  resolvePageInputValue(null, 2, 4),
  "4",
  "missing page input state falls back to the current page",
);

// 2b. PDF.js error status extraction for range-streamed documents
assert.deepEqual(
  extractPdfLoadError(
    Object.assign(new Error('Missing PDF "https://app.example/file.pdf".'), {
      name: "MissingPDFException",
    }),
  ),
  {
    status: 404,
    message: 'Missing PDF "https://app.example/file.pdf".',
  },
  "MissingPDFException maps to HTTP 404",
);
assert.deepEqual(
  extractPdfLoadError({ name: "MissingPDFException" }),
  {
    status: 404,
    message: "This PDF isn’t available yet.",
  },
  "MissingPDFException without message falls back to friendly 404 message",
);
assert.deepEqual(
  extractPdfLoadError(
    Object.assign(new Error("Unexpected server response (503)."), {
      name: "UnexpectedResponseException",
      status: 503,
    }),
  ),
  {
    status: 503,
    message: "Unexpected server response (503).",
  },
  "UnexpectedResponseException preserves numeric HTTP status",
);
assert.deepEqual(
  extractPdfLoadError(
    Object.assign(new Error("Unexpected server response (404)."), {
      name: "ResponseException",
      status: 404,
      missing: true,
    }),
  ),
  {
    status: 404,
    message: "Unexpected server response (404).",
  },
  "pdfjs-dist v6 ResponseException preserves status 404",
);
assert.deepEqual(
  extractPdfLoadError(
    Object.assign(new Error("Missing local PDF"), {
      name: "ResponseException",
      status: 0,
      missing: true,
    }),
  ),
  {
    status: 404,
    message: "Missing local PDF",
  },
  "ResponseException with missing=true and status=0 maps to 404",
);
assert.deepEqual(
  extractPdfLoadError(new Error("Network error")),
  { message: "Network error" },
  "generic Error omits status while preserving message",
);
assert.deepEqual(
  extractPdfLoadError("unexpected"),
  { message: "Could not render this PDF right now." },
  "non-object errors fall back safely",
);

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

// 3c. Exam shortcut blocking inside desktop citation drawer
assert.ok(
  EXAM_SHORTCUT_BLOCK_SELECTOR.split(",")
    .map((part) => part.trim())
    .includes("[data-citation-drawer]"),
  "EXAM_SHORTCUT_BLOCK_SELECTOR includes [data-citation-drawer]",
);
const matchesCitationDrawer = (selector: string) =>
  selector
    .split(",")
    .map((part) => part.trim())
    .includes("[data-citation-drawer]");
assert.equal(
  isExamShortcutBlockedTarget({
    closest: (selector: string) =>
      matchesCitationDrawer(selector) ? { getAttribute: () => "true" } : null,
  }),
  true,
  'element inside [data-citation-drawer="true"] blocks exam shortcuts',
);
assert.equal(
  isExamShortcutBlockedTarget({
    parentElement: {
      closest: (selector: string) =>
        matchesCitationDrawer(selector) ? { getAttribute: () => "true" } : null,
    },
  }),
  true,
  'text node inside [data-citation-drawer="true"] blocks exam shortcuts',
);
assert.equal(
  isExamShortcutBlockedTarget({ closest: () => null }),
  false,
  "exam workspace elements outside the drawer still allow exam shortcuts",
);

// 3d. Citation drawer recovery/retry wiring and accessible fallback states
const citationDrawerSource = readFileSync(
  new URL("../components/finals/CitationDrawer.tsx", import.meta.url),
  "utf8",
);
const pdfPageCanvasSource = readFileSync(
  new URL("../components/finals/PdfPageCanvas.tsx", import.meta.url),
  "utf8",
);
const citationDrawerCss = readFileSync(
  new URL("../components/finals/CitationDrawer.module.css", import.meta.url),
  "utf8",
);

// Page text fetch retries rerun the keyed effect after clearing stale error state.
assert.ok(
  citationDrawerSource.includes("const [pageTextRetryState, setPageTextRetryState] = useState({ nonce: openNonce, token: 0 });") &&
    citationDrawerSource.includes("const pageTextRetryKey = pageTextRetryState.nonce === openNonce ? pageTextRetryState.token : 0;"),
  "page text retry key state is scoped to the open citation nonce",
);
assert.ok(
  citationDrawerSource.includes("const retryToken = retryState.nonce === openNonce ? retryState.token : 0;"),
  "PDF retry cache-bypass token resets when a different citation opens",
);
assert.ok(
  citationDrawerSource.includes(
    "[activeCitation, currentPage, openNonce, onPageChange, tab, pageTextRetryKey]",
  ),
  "page text fetch effect depends on pageTextRetryKey plus lazy tab/nonce props",
);
assert.ok(
  citationDrawerSource.includes("setPageTextState(null);") &&
    /setPageTextRetryState\(\(current\) => \(\{[\s\S]*?nonce: openNonce/.test(citationDrawerSource),
  "page text retry clears stale state and increments retry key",
);
assert.ok(
  citationDrawerSource.includes("onClick={handleRetryPageText}") &&
    citationDrawerSource.includes("textTabRef.current?.focus();"),
  "page text error retry action refetches and focuses the Page text tab",
);
assert.ok(
  citationDrawerSource.includes("controller.abort();") &&
    citationDrawerSource.includes("if (controller.signal.aborted) return;"),
  "page text fetch keeps abort handling on cleanup and stale responses",
);

// HighlightedPageText uses findHighlightRanges, and banner/dismissal/highlights are scoped to citedPage.
assert.ok(
  citationDrawerSource.includes("const ranges = findHighlightRanges(text, query);") &&
    !citationDrawerSource.includes("lowerText.indexOf(lowerQuery"),
  "HighlightedPageText delegates matching to findHighlightRanges instead of literal indexOf",
);
assert.ok(
  citationDrawerSource.includes(
    "const [excerptDismissedState, setExcerptDismissedState] = useState<{ nonce: number } | null>(null);",
  ) &&
    citationDrawerSource.includes(
      "const excerptDismissed = excerptDismissedState?.nonce === openNonce;",
    ) &&
    citationDrawerSource.includes("setExcerptDismissedState({ nonce: openNonce });"),
  "excerpt banner dismissal is keyed only by openNonce so it persists across page navigation",
);
assert.ok(
  citationDrawerSource.includes(
    "const citedPage = clampPageNumber(activeCitation.page ?? 1, resolvedTotalPages);",
  ) &&
    citationDrawerSource.includes("const isOnCitedPage = currentPage === citedPage;") &&
    citationDrawerSource.includes(
      "const showExcerptBanner = Boolean(activeExcerpt) && isOnCitedPage && !excerptDismissed;",
    ) &&
    citationDrawerSource.includes(
      "query={isOnCitedPage ? activeCitation.highlightQuery : undefined}",
    ),
  "cited passage banner and highlightQuery apply only when currentPage matches citedPage",
);

// PDF unavailable recovery has one Retry PDF action; fallback switches to Page text.
const retryPdfLabels = citationDrawerSource.match(/>\s*Retry PDF\s*</g) ?? [];
assert.equal(retryPdfLabels.length, 1, "only one Retry PDF action is rendered per state");
assert.equal(
  (citationDrawerSource.match(/onClick=\{handleRetryPdf\}/g) ?? []).length,
  1,
  "single Retry PDF handler binding",
);
assert.match(
  citationDrawerSource,
  /const handleRetryPdf = useCallback\(\(\) => \{[\s\S]*?requestAnimationFrame\(\(\) => \{\s*pdfTabRef\.current\?\.focus\(\);/,
  "Retry PDF restores focus to the PDF tab after the recovery notice unmounts",
);
assert.ok(
  citationDrawerSource.includes("onClick={handleSwitchToPageText}") &&
    citationDrawerSource.includes("View Page text"),
  "PDF unavailable fallback offers a View Page text action",
);

// Header actions stay in the tab order with aria-disabled + description instead of disabled removal.
assert.equal(
  (citationDrawerSource.match(/aria-disabled=\{activePdfUnavailable \? true : undefined\}/g) ?? [])
    .length,
  2,
  "download and open-in-new-tab actions expose aria-disabled when PDF unavailable",
);
assert.equal(
  (
    citationDrawerSource.match(
      /aria-describedby=\{\s*activePdfUnavailable \? "citation-pdf-recovery-notice" : undefined\s*\}/g,
    ) ?? []
  ).length,
  2,
  "disabled header actions point aria-describedby at the recovery notice",
);
assert.equal(
  (citationDrawerSource.match(/if \(activePdfUnavailable\) event\.preventDefault\(\);/g) ?? [])
    .length,
  2,
  "disabled header actions prevent activation while remaining focusable",
);
assert.ok(
  citationDrawerSource.includes('id="citation-pdf-recovery-notice"') &&
    citationDrawerCss.includes('.iconAction[aria-disabled="true"]'),
  "recovery notice target and disabled action styling exist",
);
const recoveryNoticeIndex = citationDrawerSource.indexOf('id="citation-pdf-recovery-notice"');
const recoveryStatusIndex = citationDrawerSource.indexOf(
  'role="status"',
  recoveryNoticeIndex,
);
const recoveryStatusEndIndex = citationDrawerSource.indexOf(
  "</div>",
  recoveryStatusIndex,
);
const recoveryRetryIndex = citationDrawerSource.indexOf(
  "onClick={handleRetryPdf}",
  recoveryStatusIndex,
);
assert.ok(
  recoveryNoticeIndex >= 0 &&
    recoveryStatusIndex > recoveryNoticeIndex &&
    recoveryStatusEndIndex > recoveryStatusIndex &&
    recoveryRetryIndex > recoveryStatusEndIndex,
  "Retry PDF button lives outside the role=status live region",
);

// Cited passage excerpt is keyboard-focusable/scrollable and resizeHandle keeps a forced-colors focus ring.
assert.match(
  citationDrawerSource,
  /<span[^>]*id="citation-excerpt-label"[^>]*className=\{styles\.excerptLabel\}/,
  "cited passage label exposes an id for aria-labelledby",
);
assert.match(
  citationDrawerSource,
  /<p[^>]*className=\{styles\.excerptText\}[^>]*tabIndex=\{0\}[^>]*aria-labelledby="citation-excerpt-label"/,
  "cited passage excerpt is keyboard-focusable (tabIndex=0) and linked to its label",
);
assert.match(
  citationDrawerCss,
  /\.excerptText:focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--focus\);[\s\S]*?outline-offset:\s*2px;/,
  "cited passage excerpt defines a visible :focus-visible outline",
);
assert.match(
  citationDrawerCss,
  /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\.resizeHandle:focus-visible\s*\{[\s\S]*?outline:\s*2px solid Highlight;[\s\S]*?\.resizeHandle:focus-visible\s+\.resizePill\s*\{[\s\S]*?outline:\s*2px solid Highlight;/,
  "resizeHandle defines a forced-colors focus outline using Highlight",
);

// PdfPageCanvas keeps #246 retryToken plus a local renderRetryKey for render retries.
assert.ok(
  pdfPageCanvasSource.includes("const [renderRetryKey, setRenderRetryKey] = useState(0);") &&
    /setRenderRetryKey\(\(key\) => key \+ 1\);/.test(pdfPageCanvasSource),
  "PdfPageCanvas has local renderRetryKey retry state",
);
assert.ok(
  pdfPageCanvasSource.includes("[activeDoc, page, zoom, containerWidth, renderRetryKey]") &&
    !pdfPageCanvasSource.includes("setRetryToken"),
  "render retry reruns only page rendering without reloading the PDF",
);
assert.ok(
  pdfPageCanvasSource.includes("[pdfUrl, retryToken]") &&
    pdfPageCanvasSource.includes(
      "loaded?.url === pdfUrl && loaded.retryToken === retryToken ? loaded.pdf : null",
    ),
  "loaded document is cleared/survives only for matching URL and retryToken",
);
assert.ok(
  pdfPageCanvasSource.includes("setLoaded(null);") &&
    pdfPageCanvasSource.includes("loadingTask.destroy()") &&
    pdfPageCanvasSource.includes("pdf.cleanup()") &&
    pdfPageCanvasSource.includes("pdfDocumentCache.unpin(pdfUrl)"),
  "PDF load effect invalidates stale loaded state and cleans up on URL/token changes",
);
assert.ok(
  citationDrawerSource.includes("retryToken={retryToken}") &&
    citationDrawerSource.includes("documentTitle={resolvedTitle}") &&
    citationDrawerSource.includes("totalPages={resolvedTotalPages}") &&
    citationDrawerSource.includes("onSwitchToPageText={handleSwitchToPageText}"),
  "CitationDrawer preserves #242 canvas props and wires Page text switching",
);
assert.ok(
  pdfPageCanvasSource.includes("documentTitle?: string;") &&
    pdfPageCanvasSource.includes("totalPages?: number | null;") &&
    pdfPageCanvasSource.includes('role="img"') &&
    pdfPageCanvasSource.includes("aria-label={canvasLabel}"),
  "PdfPageCanvas preserves #242 canvas title/total props and accessible role/label",
);
const renderErrorIndex = pdfPageCanvasSource.indexOf(
  'className={styles.recoveryContent} role="alert"',
);
const renderErrorEndIndex = pdfPageCanvasSource.indexOf("</div>", renderErrorIndex);
const renderRetryIndex = pdfPageCanvasSource.indexOf("setRenderRetryKey", renderErrorIndex);
assert.ok(
  renderErrorIndex >= 0 &&
    renderErrorEndIndex > renderErrorIndex &&
    renderRetryIndex > renderErrorEndIndex,
  "render error Retry/Page text actions live outside the role=alert live region",
);

// 3e. MistakeNoteDrawer routes parsed course PDFs to CitationDrawer and keeps external fallback.
const studyDeskSource = readFileSync(
  new URL("../components/finals/StudyDesk.tsx", import.meta.url),
  "utf8",
);
const studyDeskCss = readFileSync(
  new URL("../components/finals/StudyDesk.module.css", import.meta.url),
  "utf8",
);
const mistakeDrawerStart = studyDeskSource.indexOf("export function MistakeNoteDrawer(");
const mistakeDrawerEnd = studyDeskSource.indexOf("export default function StudyDesk(", mistakeDrawerStart);
assert.ok(
  mistakeDrawerStart >= 0 && mistakeDrawerEnd > mistakeDrawerStart,
  "MistakeNoteDrawer definition found in StudyDesk.tsx",
);
const mistakeDrawerSource = studyDeskSource.slice(mistakeDrawerStart, mistakeDrawerEnd);
assert.ok(
  mistakeDrawerSource.includes("const { openCitation } = useCitationDrawer();"),
  "MistakeNoteDrawer reads openCitation from useCitationDrawer()",
);
const parsedBranchMatch = mistakeDrawerSource.match(
  /\{parsedSource \? \(([\s\S]*?)\) : \(([\s\S]*?)\)\}/,
);
assert.ok(
  parsedBranchMatch,
  "MistakeNoteDrawer branches on parsedSource for inline drawer vs external link",
);
const [, parsedPdfBranch, externalFallbackBranch] = parsedBranchMatch;
assert.ok(
  parsedPdfBranch.includes("<button") &&
    parsedPdfBranch.includes('type="button"') &&
    parsedPdfBranch.includes("openCitation(") &&
    parsedPdfBranch.includes("course: parsedSource.course") &&
    parsedPdfBranch.includes("documentId: parsedSource.documentId") &&
    parsedPdfBranch.includes("page: parsedSource.page") &&
    parsedPdfBranch.includes("cleanSourceLabel(") &&
    parsedPdfBranch.includes("event.currentTarget") &&
    !parsedPdfBranch.includes("ExternalLink") &&
    !parsedPdfBranch.includes('target="_blank"'),
  "MistakeNoteDrawer renders an inline button calling openCitation with event.currentTarget and no ExternalLink icon for parsed course PDFs",
);
assert.ok(
  externalFallbackBranch.includes("<a") &&
    externalFallbackBranch.includes('target="_blank"') &&
    externalFallbackBranch.includes('rel="noreferrer"') &&
    externalFallbackBranch.includes("<ExternalLink"),
  "MistakeNoteDrawer retains target=_blank anchor with ExternalLink only for non-PDF URLs",
);
const noteSourceLinkRule = studyDeskCss.match(/\.noteSourceLink\s*\{([\s\S]*?)\}/);
assert.ok(noteSourceLinkRule, ".noteSourceLink rule exists in StudyDesk.module.css");
assert.ok(
  noteSourceLinkRule[1].includes("border: 0;") &&
    noteSourceLinkRule[1].includes("background: transparent;") &&
    noteSourceLinkRule[1].includes("font: inherit;") &&
    noteSourceLinkRule[1].includes("cursor: pointer;") &&
    noteSourceLinkRule[1].includes("min-height: var(--target-min, 2.75rem);"),
  ".noteSourceLink resets native button styles while preserving touch target",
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

// 5. Streaming PDF verification, fallback, stream cancellation, prefix listing, and streaming importPdf.
function chunkedStream(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

const multiChunks = [
  new TextEncoder().encode("%PDF-1.7\nchunk-one\n"),
  new TextEncoder().encode("chunk-two\n"),
  new TextEncoder().encode("%%EOF\n"),
];
const multiBytes = Buffer.concat(multiChunks);
const multiSha = createHash("sha256").update(multiBytes).digest("hex");
const multiDoc: Document = {
  ...document,
  id: "multi-doc",
  bytes: multiBytes.byteLength,
  sha256: multiSha,
};
const multiKey = pdfObjectKey("pharmacokinetics", multiDoc);

// 5a. Multi-chunk streaming verification does not call arrayBuffer().
let arrayBufferCalled = false;
const streamingBucket: Pick<PdfStorageBucket, "get"> = {
  async get(key) {
    if (key !== multiKey) return null;
    return {
      size: multiBytes.byteLength,
      body: chunkedStream(multiChunks),
      arrayBuffer: async () => {
        arrayBufferCalled = true;
        return multiBytes.buffer.slice(multiBytes.byteOffset, multiBytes.byteOffset + multiBytes.byteLength);
      },
    };
  },
};
assert.equal(
  await verifyStoredPdfWithBucket(streamingBucket, multiKey, multiDoc),
  true,
  "multi-chunk streaming verification succeeds",
);
assert.equal(arrayBufferCalled, false, "streaming verification avoids buffering via arrayBuffer()");

// 5b. Multi-chunk SHA mismatch is rejected via streaming.
const wrongMultiDoc: Document = { ...multiDoc, sha256: otherSha };
assert.equal(
  await verifyStoredPdfWithBucket(streamingBucket, multiKey, wrongMultiDoc),
  false,
  "multi-chunk SHA mismatch is rejected",
);
assert.equal(arrayBufferCalled, false, "multi-chunk mismatch still avoids arrayBuffer()");

// 5c. Size mismatch cancels the body stream without reading it.
let sizeMismatchCancelled = false;
assert.equal(
  await verifyStoredPdfWithBucket(
    {
      async get() {
        return {
          size: multiBytes.byteLength + 1,
          body: chunkedStream(multiChunks, () => {
            sizeMismatchCancelled = true;
          }),
        };
      },
    },
    multiKey,
    multiDoc,
  ),
  false,
  "size mismatch fails verification",
);
assert.equal(sizeMismatchCancelled, true, "size mismatch cancels unread stream");

// 5d. Stream exceeding declared bytes cancels early and returns false.
let overflowCancelled = false;
assert.equal(
  await verifyStoredPdfWithBucket(
    {
      async get() {
        return {
          size: multiBytes.byteLength,
          body: chunkedStream(
            [...multiChunks, new Uint8Array([0x21]), new Uint8Array([0x22])],
            () => {
              overflowCancelled = true;
            },
          ),
        };
      },
    },
    multiKey,
    multiDoc,
  ),
  false,
  "overflowing stream fails verification",
);
assert.equal(overflowCancelled, true, "overflowing stream is cancelled");

// 5e. Fallback to arrayBuffer() only when body has no getReader method.
let fallbackArrayBufferCalled = false;
assert.equal(
  await verifyStoredPdfWithBucket(
    {
      async get() {
        return {
          size: multiBytes.byteLength,
          body: null,
          arrayBuffer: async () => {
            fallbackArrayBufferCalled = true;
            return multiBytes.buffer.slice(multiBytes.byteOffset, multiBytes.byteOffset + multiBytes.byteLength);
          },
        };
      },
    },
    multiKey,
    multiDoc,
  ),
  true,
  "fallback to arrayBuffer succeeds when body has no getReader",
);
assert.equal(fallbackArrayBufferCalled, true, "fallback invokes arrayBuffer()");

// 5f. Paginated prefix listing collects keys across pages in minimal subrequests.
const listCalls: Array<{ prefix?: string; limit?: number; cursor?: string }> = [];
const paginatedKeys = await listCourseObjectKeysWithBucket(
  {
    async list(options) {
      listCalls.push(options ?? {});
      if (!options?.cursor) {
        return {
          objects: [{ key: objectKey }, { key: "finals/pharmacokinetics/stale/old.pdf" }],
          truncated: true,
          cursor: "page-2",
        };
      }
      return {
        objects: [{ key: multiKey }],
        truncated: false,
      };
    },
  },
  "pharmacokinetics",
);
assert.equal(listCalls.length, 2, "paginated list follows truncated cursor");
assert.deepEqual(listCalls[0], { prefix: "finals/pharmacokinetics/", limit: 1000 });
assert.deepEqual(listCalls[1], { prefix: "finals/pharmacokinetics/", limit: 1000, cursor: "page-2" });
assert.equal(paginatedKeys.has(objectKey), true);
assert.equal(paginatedKeys.has(multiKey), true);
assert.equal(paginatedKeys.has("finals/pharmacokinetics/missing/none.pdf"), false);

// 5g. Streaming importPdfWithBucket enforces content type, size, digest, and preserves R2 errors.
const makeHttpError = (message: string, status: number) => Object.assign(new Error(message), { status });
const hasStatus = (status: number) => (error: unknown) =>
  error instanceof Error && "status" in error && (error as { status: number }).status === status;

const uploaded = new Map<string, { bytes: Uint8Array; options?: PdfStoragePutOptions }>();
const streamingPutBucket: Pick<Required<PdfStorageBucket>, "put"> = {
  async put(key, value, options) {
    const chunks: Uint8Array[] = [];
    if (value instanceof Uint8Array) {
      chunks.push(value);
    } else {
      const reader = value.getReader();
      try {
        for (;;) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          chunks.push(chunk);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const merged = new Uint8Array(Buffer.concat(chunks));
    if (options?.sha256) {
      const actual = createHash("sha256").update(merged).digest("hex");
      if (actual !== options.sha256) {
        throw new Error("R2 checksum mismatch");
      }
    }
    uploaded.set(key, { bytes: merged, options });
  },
};

function pdfRequest(body: ReadableStream<Uint8Array> | null, contentType = "application/pdf") {
  const init: RequestInit & { duplex?: "half" } = {
    method: "POST",
    headers: { "Content-Type": contentType },
    body,
  };
  if (body) init.duplex = "half";
  return new Request("https://app.example/api/finals-admin?course=pharmacokinetics&file=multi-doc", init);
}

await assert.rejects(
  () => importPdfWithBucket(streamingPutBucket, multiKey, multiDoc, pdfRequest(chunkedStream(multiChunks), "text/plain"), makeHttpError),
  hasStatus(415),
  "non-PDF content type is rejected with 415",
);

await importPdfWithBucket(streamingPutBucket, multiKey, multiDoc, pdfRequest(chunkedStream(multiChunks)), makeHttpError);
assert.deepEqual(uploaded.get(multiKey)?.bytes, new Uint8Array(multiBytes), "valid streaming upload stores exact bytes");
assert.equal(uploaded.get(multiKey)?.options?.sha256, multiSha, "streaming upload passes sha256 to R2 put");
assert.equal(uploaded.get(multiKey)?.options?.httpMetadata?.contentType, "application/pdf");

uploaded.clear();
await assert.rejects(
  () => importPdfWithBucket(
    streamingPutBucket,
    multiKey,
    multiDoc,
    pdfRequest(chunkedStream([...multiChunks, new Uint8Array([0x00])])),
    makeHttpError,
  ),
  hasStatus(400),
  "oversized upload is rejected with 400",
);
assert.equal(uploaded.size, 0, "oversized upload leaves no stored object");

await assert.rejects(
  () => importPdfWithBucket(
    streamingPutBucket,
    multiKey,
    multiDoc,
    pdfRequest(chunkedStream(multiChunks.slice(0, 2))),
    makeHttpError,
  ),
  hasStatus(400),
  "truncated upload is rejected with 400",
);
assert.equal(uploaded.size, 0, "truncated upload leaves no stored object");

const corruptedBytes = new Uint8Array(multiBytes);
corruptedBytes[0] ^= 0xff;
await assert.rejects(
  () => importPdfWithBucket(
    streamingPutBucket,
    multiKey,
    multiDoc,
    pdfRequest(chunkedStream([corruptedBytes.slice(0, 10), corruptedBytes.slice(10)])),
    makeHttpError,
  ),
  hasStatus(400),
  "same-size wrong-digest upload is rejected with 400",
);
assert.equal(uploaded.size, 0, "wrong-digest upload leaves no stored object");

await assert.rejects(
  () => importPdfWithBucket(
    {
      async put() {
        throw new Error("R2 storage outage");
      },
    },
    multiKey,
    multiDoc,
    pdfRequest(chunkedStream(multiChunks)),
    makeHttpError,
  ),
  (error: unknown) => error instanceof Error && error.message === "R2 storage outage" && !("status" in error),
  "genuine R2 storage failure is not masked as a 400 mismatch",
);

// 6. Client-side PDF document LRU cache: eviction cleanup, active-document pinning, and reopen reuse.
type MockPdfDoc = DisposablePdfDocument & {
  id: string;
  cleaned: number;
  destroyed: number;
};

const makeMockPdf = (id: string): MockPdfDoc => ({
  id,
  cleaned: 0,
  destroyed: 0,
  cleanup() {
    this.cleaned += 1;
  },
  destroy() {
    this.destroyed += 1;
  },
});

assert.equal(DEFAULT_PDF_DOCUMENT_CACHE_LIMIT, 4);
const pdfCache = new PdfDocumentCache<MockPdfDoc>(4);
const doc1 = makeMockPdf("doc-1");
const doc2 = makeMockPdf("doc-2");
const doc3 = makeMockPdf("doc-3");
const doc4 = makeMockPdf("doc-4");
const doc5 = makeMockPdf("doc-5");

pdfCache.set("/api/finals/c/file/1", doc1);
pdfCache.set("/api/finals/c/file/2", doc2);
pdfCache.set("/api/finals/c/file/3", doc3);
pdfCache.set("/api/finals/c/file/4", doc4);
assert.equal(pdfCache.size, 4);

// Reopening doc-1 promotes it to most-recently-used without evicting anything.
assert.equal(pdfCache.get("/api/finals/c/file/1"), doc1);

// Adding a 5th distinct PDF evicts doc-2 (now LRU) and invokes both cleanup() and destroy().
pdfCache.set("/api/finals/c/file/5", doc5);
assert.equal(pdfCache.size, 4);
assert.equal(pdfCache.has("/api/finals/c/file/2"), false, "LRU inactive document is evicted");
assert.equal(doc2.cleaned, 1, "evicted document calls cleanup()");
assert.equal(doc2.destroyed, 1, "evicted document calls destroy()");
assert.equal(doc1.cleaned, 0, "reopened MRU document stays cached");
assert.equal(doc1.destroyed, 0);

// Active-document pinning prevents eviction of the currently active document even when it is LRU.
const pinnedCache = new PdfDocumentCache<MockPdfDoc>(2);
const pinnedA = makeMockPdf("a");
const pinnedB = makeMockPdf("b");
const pinnedC = makeMockPdf("c");
pinnedCache.pin("/a");
pinnedCache.set("/a", pinnedA);
pinnedCache.set("/b", pinnedB);
// /a is oldest (LRU) but pinned; inserting /c must evict /b instead of /a.
pinnedCache.set("/c", pinnedC);
assert.equal(pinnedCache.has("/a"), true, "pinned active document is never evicted");
assert.equal(pinnedA.cleaned, 0);
assert.equal(pinnedA.destroyed, 0);
assert.equal(pinnedCache.has("/b"), false, "oldest unpinned document is evicted instead");
assert.equal(pinnedB.cleaned, 1);
assert.equal(pinnedB.destroyed, 1);
assert.equal(pinnedCache.has("/c"), true);

// If all entries are temporarily pinned above capacity, unpinning triggers deferred eviction.
pinnedCache.pin("/c");
const pinnedD = makeMockPdf("d");
pinnedCache.set("/d", pinnedD);
assert.equal(pinnedCache.has("/a"), true);
assert.equal(pinnedCache.has("/c"), true);
assert.equal(pinnedCache.has("/d"), false, "unpinned new entry is evicted if older entries are all pinned");
assert.equal(pinnedD.cleaned, 1);
assert.equal(pinnedD.destroyed, 1);

const pinnedE = makeMockPdf("e");
pinnedCache.pin("/e");
pinnedCache.set("/e", pinnedE);
assert.equal(pinnedCache.size, 3, "temporarily allows >max when every entry is pinned");
pinnedCache.unpin("/a");
assert.equal(pinnedCache.size, 2, "unpinning triggers deferred eviction of oldest inactive doc");
assert.equal(pinnedCache.has("/a"), false);
assert.equal(pinnedA.cleaned, 1);
assert.equal(pinnedA.destroyed, 1);

// Also verify pdfjs-dist v6 shape where destroy() lives on pdf.loadingTask.
let loadingTaskDestroyed = 0;
let loadingTaskCleaned = 0;
const v6Cache = new PdfDocumentCache<DisposablePdfDocument>(1);
v6Cache.set("/v6-a", {
  cleanup() {
    loadingTaskCleaned += 1;
  },
  loadingTask: {
    destroy() {
      loadingTaskDestroyed += 1;
    },
  },
});
v6Cache.set("/v6-b", makeMockPdf("v6-b"));
assert.equal(loadingTaskCleaned, 1, "pdfjs v6 eviction calls pdf.cleanup()");
assert.equal(loadingTaskDestroyed, 1, "pdfjs v6 eviction calls pdf.loadingTask.destroy()");

// 7. Lazy ?view=page gating and bounded page-text LRU cache reuse.
assert.equal(shouldFetchPageText(false, "text", false), false, "no fetch when drawer is closed");
assert.equal(shouldFetchPageText(true, "pdf", false), false, "no ?view=page fetch on PDF tab");
assert.equal(shouldFetchPageText(true, "text", true), false, "no ?view=page fetch on cache hit");
assert.equal(shouldFetchPageText(true, "text", false), true, "fetches ?view=page on text tab cache miss");

assert.equal(DEFAULT_PAGE_TEXT_CACHE_LIMIT, 50);
const textCache = new LruCache<string, { page: number; text: string }>(3);
textCache.set("course::doc::1", { page: 1, text: "slide 1" });
textCache.set("course::doc::2", { page: 2, text: "slide 2" });
textCache.set("course::doc::3", { page: 3, text: "slide 3" });
// Revisiting page 1 serves cached text and promotes it to MRU.
assert.deepEqual(textCache.get("course::doc::1"), { page: 1, text: "slide 1" });
textCache.set("course::doc::4", { page: 4, text: "slide 4" });
assert.equal(textCache.size, 3, "page-text cache stays bounded");
assert.equal(textCache.has("course::doc::2"), false, "LRU page-text entry is evicted");
assert.equal(textCache.has("course::doc::1"), true, "revisited page-text entry remains cached");

// 8. HTTP error status mapping from pdfjs.getDocument rejections (404 fallback preservation).
assert.deepEqual(
  mapPdfLoadError({ name: "ResponseException", status: 404, missing: true, message: "Unexpected server response (404)" }),
  { status: 404, message: "Unexpected server response (404)" },
  "ResponseException 404 maps to status 404 for CitationDrawer fallback",
);
assert.deepEqual(
  mapPdfLoadError({ name: "MissingPDFException", message: "Missing PDF" }),
  { status: 404, message: "Missing PDF" },
  "MissingPDFException maps to status 404",
);
assert.deepEqual(
  mapPdfLoadError({ name: "ResponseException", status: 503, missing: false, message: "Service Unavailable" }),
  { status: 503, message: "Service Unavailable" },
  "non-404 ResponseException preserves HTTP status and message",
);
assert.deepEqual(
  mapPdfLoadError(new Error("Corrupt stream")),
  { message: "Corrupt stream" },
  "generic Error maps without an HTTP status",
);

// 9. Lazy citation drawer error boundary, synchronous loading/error shell, retry recovery, and bundle isolation.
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

const rootDir = process.cwd();
const importFromRoot = (relPath: string) =>
  import(pathToFileURL(path.join(rootDir, relPath)).href);

let CitationDrawerErrorBoundary: typeof import("../components/finals/CitationDrawerErrorBoundary").CitationDrawerErrorBoundary;
let deriveCitationDrawerErrorBoundaryState: typeof import("../components/finals/CitationDrawerErrorBoundary").deriveCitationDrawerErrorBoundaryState;
let CitationDrawerShell: typeof import("../components/finals/CitationDrawerShell").CitationDrawerShell;
let HighlightedPageText: typeof import("../components/finals/CitationDrawer").HighlightedPageText;

try {
  const [boundaryMod, shellMod, drawerMod] = await Promise.all([
    importFromRoot("components/finals/CitationDrawerErrorBoundary.tsx"),
    importFromRoot("components/finals/CitationDrawerShell.tsx"),
    importFromRoot("components/finals/CitationDrawer.tsx"),
  ]);
  CitationDrawerErrorBoundary = boundaryMod.CitationDrawerErrorBoundary;
  deriveCitationDrawerErrorBoundaryState = boundaryMod.deriveCitationDrawerErrorBoundaryState;
  CitationDrawerShell = shellMod.CitationDrawerShell;
  HighlightedPageText = drawerMod.HighlightedPageText;
} finally {
  styleStubHook.deregister();
}

// 9a. Error boundary captures errors and resets automatically on openNonce or retryNonce changes.
const chunkError = new Error("Failed to fetch dynamically imported module: CitationDrawer.js");
assert.equal(
  CitationDrawerErrorBoundary.getDerivedStateFromError(chunkError).error,
  chunkError,
  "getDerivedStateFromError preserves Error instances",
);
assert.equal(
  CitationDrawerErrorBoundary.getDerivedStateFromError("ChunkLoadError").error?.message,
  "ChunkLoadError",
  "getDerivedStateFromError wraps non-Error throwables",
);
assert.deepEqual(
  deriveCitationDrawerErrorBoundaryState(
    { resetKey: "2:0" },
    { error: chunkError, resetKey: "1:0" },
  ),
  { error: null, resetKey: "2:0" },
  "error boundary resets automatically when openNonce changes",
);
assert.deepEqual(
  deriveCitationDrawerErrorBoundaryState(
    { resetKey: "1:1" },
    { error: chunkError, resetKey: "1:0" },
  ),
  { error: null, resetKey: "1:1" },
  "error boundary resets automatically when retryNonce increments",
);
assert.equal(
  deriveCitationDrawerErrorBoundaryState(
    { resetKey: "1:0" },
    { error: chunkError, resetKey: "1:0" },
  ),
  null,
  "error boundary keeps caught error while resetKey is unchanged",
);

let reportedBoundaryError: Error | null = null;
const healthyChild = createElement("div", null, "loaded-drawer");
const errorFallbackNode = createElement("div", null, "error-fallback");
const boundaryInstance = new CitationDrawerErrorBoundary({
  resetKey: "1:0",
  fallback: errorFallbackNode,
  onError: (err) => {
    reportedBoundaryError = err;
  },
  children: healthyChild,
});
assert.equal(boundaryInstance.render(), healthyChild, "renders children when no error is caught");
boundaryInstance.componentDidCatch(chunkError, { componentStack: "" });
assert.equal(reportedBoundaryError, chunkError, "componentDidCatch notifies onError callback");
boundaryInstance.state = { error: chunkError, resetKey: "1:0" };
assert.equal(
  boundaryInstance.render(),
  errorFallbackNode,
  "renders local fallback when error state is set",
);

// 9b. Synchronous loading and error shells on desktop and mobile with exact sourceLink URLs.
const sampleCitation = {
  course: "pharmacokinetics",
  documentId: "formula-sheet",
  page: 7,
  label: "Formula sheet · p. 7",
};
const expectedPdfUrl = sourceLink(sampleCitation.course, {
  documentId: sampleCitation.documentId,
  page: 7,
  label: sampleCitation.label,
});
assert.equal(expectedPdfUrl, "/api/finals/pharmacokinetics/file/formula-sheet#page=7");

const desktopLoadingHtml = renderToStaticMarkup(
  createElement(CitationDrawerShell, {
    mode: "loading",
    activeCitation: sampleCitation,
    currentPage: 7,
    openNonce: 1,
    isDesktop: true,
    drawerWidthPct: 48,
    onClose: () => {},
  }),
);
assert.ok(
  desktopLoadingHtml.includes('class="desktopOverlay"') &&
    desktopLoadingHtml.includes("--citation-drawer-width:48%") &&
    desktopLoadingHtml.includes('class="desktopShellPane"'),
  "desktop loading shell fills the reserved --citation-drawer-width pane",
);
assert.ok(
  desktopLoadingHtml.includes('data-citation-drawer="true"') &&
    desktopLoadingHtml.includes('data-citation-drawer-shell="loading"'),
  "desktop loading shell marks itself with data-citation-drawer attributes",
);
assert.ok(
  desktopLoadingHtml.includes("Formula sheet · p. 7") &&
    desktopLoadingHtml.includes('role="status"') &&
    desktopLoadingHtml.includes(`href="${expectedPdfUrl}"`) &&
    desktopLoadingHtml.includes('aria-label="Close PDF drawer"'),
  "desktop loading shell shows citation label, loading status, exact PDF link, and Close button",
);

const mobileLoadingHtml = renderToStaticMarkup(
  createElement(CitationDrawerShell, {
    mode: "loading",
    activeCitation: sampleCitation,
    currentPage: 7,
    openNonce: 1,
    isDesktop: false,
    drawerWidthPct: 48,
    onClose: () => {},
  }),
);
assert.ok(
  mobileLoadingHtml.includes("<dialog") &&
    mobileLoadingHtml.includes('class="mobileDialog"') &&
    mobileLoadingHtml.includes('aria-modal="true"') &&
    mobileLoadingHtml.includes(`href="${expectedPdfUrl}"`) &&
    mobileLoadingHtml.includes('aria-label="Close PDF drawer"'),
  "mobile loading shell uses native modal dialog matching .mobileDialog with Close and PDF link",
);

const desktopErrorHtml = renderToStaticMarkup(
  createElement(CitationDrawerShell, {
    mode: "error",
    activeCitation: sampleCitation,
    currentPage: 7,
    openNonce: 1,
    isDesktop: true,
    drawerWidthPct: 48,
    onRetry: () => {},
    onClose: () => {},
  }),
);
assert.ok(
  desktopErrorHtml.includes('data-citation-drawer-shell="error"') &&
    desktopErrorHtml.includes('class="errorPanel"') &&
    desktopErrorHtml.includes('role="alert"') &&
    desktopErrorHtml.includes(">Retry<") &&
    desktopErrorHtml.includes(">Open PDF in new tab<") &&
    desktopErrorHtml.includes(">Close<") &&
    desktopErrorHtml.includes(`href="${expectedPdfUrl}"`),
  "error shell renders Retry, Open PDF in new tab (exact sourceLink URL), and Close controls",
);
const shellAlertIndex = desktopErrorHtml.indexOf('role="alert"');
const shellAlertEndIndex = desktopErrorHtml.indexOf("</div>", shellAlertIndex);
const shellRetryBtnIndex = desktopErrorHtml.indexOf(">Retry<");
assert.ok(
  shellAlertIndex >= 0 &&
    shellAlertEndIndex > shellAlertIndex &&
    shellRetryBtnIndex > shellAlertEndIndex,
  "error shell action buttons live outside the role=alert live region",
);

const mobileErrorHtml = renderToStaticMarkup(
  createElement(CitationDrawerShell, {
    mode: "error",
    activeCitation: sampleCitation,
    currentPage: 7,
    openNonce: 1,
    isDesktop: false,
    drawerWidthPct: 48,
    onRetry: () => {},
    onClose: () => {},
  }),
);
assert.ok(
  mobileErrorHtml.includes("<dialog") &&
    mobileErrorHtml.includes('class="mobileDialog"') &&
    mobileErrorHtml.includes('data-citation-drawer-shell="error"') &&
    mobileErrorHtml.includes(">Retry<"),
  "mobile error shell renders inside the native modal dialog with Retry control",
);

// 9c. Provider error isolation, retry recovery, focus restoration, and bundle hygiene invariants.
const providerSource = readFileSync(
  new URL("../components/finals/CitationDrawerProvider.tsx", import.meta.url),
  "utf8",
);
const boundarySource = readFileSync(
  new URL("../components/finals/CitationDrawerErrorBoundary.tsx", import.meta.url),
  "utf8",
);
const shellSource = readFileSync(
  new URL("../components/finals/CitationDrawerShell.tsx", import.meta.url),
  "utf8",
);
const dialogSource = readFileSync(
  new URL("../components/finals/citation-drawer-dialog.tsx", import.meta.url),
  "utf8",
);
assert.ok(
  providerSource.includes("<CitationDrawerErrorBoundary") &&
    providerSource.includes('resetKey={`${openNonce}:${retryNonce}`}') &&
    providerSource.includes("<Suspense") &&
    providerSource.includes('mode="loading"') &&
    providerSource.includes('mode="error"') &&
    providerSource.includes("onRetry={handleRetryDrawer}"),
  "CitationDrawerProvider isolates lazy drawer with CitationDrawerErrorBoundary, Suspense loading shell, and retry handler",
);
assert.ok(
  providerSource.includes("if (!latestDrawerPromiseRef.current || hasDrawerErrorRef.current)") &&
    providerSource.includes("startDrawerLoad();") &&
    providerSource.includes("nextPromise.catch(() => {"),
  "CitationDrawerProvider clears failed import promises and triggers fresh import attempts on retry or subsequent opens",
);
assert.ok(
  providerSource.includes("triggerRef.current") &&
    providerSource.includes("pendingFocusRef.current") &&
    providerSource.includes("if (trigger.isConnected) trigger.focus();"),
  "CitationDrawerProvider preserves focus restoration when closing from loading, error, or loaded states",
);
assert.ok(
  shellSource.includes("MobileCitationDialog") &&
    shellSource.includes("useDesktopDrawerEscape") &&
    shellSource.includes("./citation-drawer-dialog") &&
    dialogSource.includes("isDrawerEscapeFocus") &&
    dialogSource.includes("useNativeDialog") &&
    dialogSource.includes("wrapModalTabFocus"),
  "CitationDrawerShell reuses shared citation-drawer-dialog primitives for desktop Escape containment and mobile dialog dismissal/focus trap",
);
assert.ok(
  providerSource.includes("import.meta.env.SSR") &&
    providerSource.includes('import("./CitationDrawer")'),
  "CitationDrawerProvider keeps SSR guard and dynamic import for CitationDrawer",
);
for (const [fileName, source] of [
  ["CitationDrawerProvider.tsx", providerSource],
  ["CitationDrawerErrorBoundary.tsx", boundarySource],
  ["CitationDrawerShell.tsx", shellSource],
  ["citation-drawer-dialog.tsx", dialogSource],
] as const) {
  assert.doesNotMatch(
    source,
    /from\s+["'](?:pdfjs-dist|react-resizable-panels|\.\/PdfPageCanvas)["']/,
    `${fileName} must not statically import pdfjs-dist, react-resizable-panels, or PdfPageCanvas`,
  );
  assert.doesNotMatch(
    source,
    /^import\s+(?!type\b)[^;]+from\s+["']\.\/CitationDrawer["']/m,
    `${fileName} must not statically value-import ./CitationDrawer`,
  );
}

// 10. Shared PUA normalization, Unicode highlight matching, miss notice, match label, and auto-scroll wiring.
const rawPuaSlide =
  "\uF0B7 Hematological malignancies \uF0E9 Vd and \uF0E9 Cl\n\n" +
  "\uF0A7 Obesity: \uF0AD Cl due to \uF0DD GFR\n" +
  "\uF0DF Ca2+ influx at \uF062-receptor (\uF044G, \uF06C = 0.693/t1/2)";
const sanitizedSlide = sanitizeDisplaySnippet(rawPuaSlide);
assert.equal(
  PUA_CODEPOINT_RE.test(sanitizedSlide),
  false,
  "sanitizeDisplaySnippet removes all PUA codepoints",
);
assert.equal(
  sanitizedSlide,
  "• Hematological malignancies ↑ Vd and ↑ Cl\n\n" +
    "• Obesity: ↑ Cl due to ↑ GFR\n" +
    "↓ Ca2+ influx at β-receptor (ΔG, λ = 0.693/t1/2)",
  "sanitizeDisplaySnippet maps Symbol/Wingdings glyphs and preserves line breaks and paragraph breaks",
);
assert.equal(
  normalizePuaSymbols("\uF0E9 Vd \uF0E0 \uF0EA Cl \uF062 \uF06C \uF044"),
  "↑ Vd → ↓ Cl β λ Δ",
  "normalizePuaSymbols maps PUA arrows and Greek letters to standard Unicode",
);

// Standard Unicode queries match both raw PUA text and sanitized text accurately.
const pkClaimQuery = "Hematological malignancies ↑ Vd and ↑ Cl";
const rawPuaRanges = findHighlightRanges(rawPuaSlide, pkClaimQuery);
assert.equal(rawPuaRanges.length, 1, "findHighlightRanges matches standard Unicode query against raw PUA text");
assert.equal(
  normalizePuaSymbols(rawPuaSlide.slice(rawPuaRanges[0].start, rawPuaRanges[0].end)),
  pkClaimQuery,
  "raw PUA highlight range wraps the exact clinical phrase",
);
const sanitizedRanges = findHighlightRanges(sanitizedSlide, pkClaimQuery);
assert.equal(sanitizedRanges.length, 1, "findHighlightRanges matches standard Unicode query against sanitized text");
assert.equal(
  sanitizedSlide.slice(sanitizedRanges[0].start, sanitizedRanges[0].end),
  pkClaimQuery,
  "sanitized highlight range wraps the exact clinical phrase",
);
const greekRanges = findHighlightRanges(rawPuaSlide, "↓ Ca2+ influx at β-receptor (ΔG, λ = 0.693/t1/2)");
assert.equal(greekRanges.length, 1, "findHighlightRanges matches Greek and arrow Unicode symbols against raw PUA text");
assert.equal(
  extractHighlightQuery("\uF0B7 Hematological malignancies \uF0E9 Vd and \uF0E9 Cl"),
  pkClaimQuery,
  "extractHighlightQuery normalizes PUA bullets and arrows",
);

// Real course data regression check: pharmacokinetics l1-handout pages 13 and 15
const pkData = JSON.parse(
  readFileSync(new URL("../data/pharmacokinetics.json", import.meta.url), "utf8"),
) as { pages?: Array<{ documentId?: string; page?: number; text?: string }> };
const l1Page13 = pkData.pages?.find((p) => p.documentId === "l1-handout" && p.page === 13)?.text ?? "";
const l1Page15 = pkData.pages?.find((p) => p.documentId === "l1-handout" && p.page === 15)?.text ?? "";
assert.ok(l1Page13.length > 0 && l1Page15.length > 0, "pharmacokinetics l1-handout pages 13 and 15 exist");
const l1Page13Ranges = findHighlightRanges(sanitizeDisplaySnippet(l1Page13), pkClaimQuery);
assert.equal(l1Page13Ranges.length, 1, "l1-handout page 13 highlights Hematological malignancies ↑ Vd and ↑ Cl");
const l1Page15Ranges = findHighlightRanges(
  sanitizeDisplaySnippet(l1Page15),
  "Aminoglycosides ↑ risk of nephrotoxicity during vancomycin therapy by >2-fold",
);
assert.equal(l1Page15Ranges.length, 1, "l1-handout page 15 highlights Aminoglycosides ↑ risk of nephrotoxicity");

// Match count header label formatting
assert.equal(formatHighlightMatchLabel(0), "No exact match");
assert.equal(formatHighlightMatchLabel(1), "1 match");
assert.equal(formatHighlightMatchLabel(3), "3 matches");

// HighlightedPageText SSR rendering: matched state vs. miss notice state vs. off-cited-page state
const matchedPageHtml = renderToStaticMarkup(
  createElement(HighlightedPageText, {
    text: sanitizedSlide,
    query: pkClaimQuery,
    isActive: true,
    showMissNotice: true,
  }),
);
assert.ok(
  matchedPageHtml.includes(`<mark>${pkClaimQuery}</mark>`) &&
    !matchedPageHtml.includes('role="status"'),
  "HighlightedPageText wraps matched Unicode text in <mark> and omits miss notice on match",
);

const missedPageHtml = renderToStaticMarkup(
  createElement(HighlightedPageText, {
    text: sanitizedSlide,
    query: "Passage not present on this slide",
    isActive: true,
    showMissNotice: true,
  }),
);
assert.ok(
  missedPageHtml.includes('role="status"') &&
    missedPageHtml.includes('class="highlightMissNotice"') &&
    missedPageHtml.includes("<pre") &&
    missedPageHtml.indexOf('role="status"') < missedPageHtml.indexOf("<pre"),
  "HighlightedPageText renders accessible role=status miss notice above <pre> when query misses on cited page",
);

const offPageMissHtml = renderToStaticMarkup(
  createElement(HighlightedPageText, {
    text: sanitizedSlide,
    query: undefined,
    isActive: true,
    showMissNotice: false,
  }),
);
assert.ok(
  !offPageMissHtml.includes('role="status"') && offPageMissHtml.includes("<pre"),
  "HighlightedPageText omits miss notice when not on cited page or query is empty",
);

// CitationDrawer PUA sanitization, auto-scroll with prefers-reduced-motion, and Clarity Desk tokens
assert.ok(
  citationDrawerSource.includes("sanitizeDisplaySnippet(activePageText.data.text)") &&
    citationDrawerSource.includes("formatHighlightMatchLabel(highlightMatchCount)") &&
    citationDrawerSource.includes("firstMarkRef") &&
    citationDrawerSource.includes("scrollIntoView({") &&
    citationDrawerSource.includes("(prefers-reduced-motion: reduce)") &&
    citationDrawerSource.includes('behavior: prefersReducedMotion ? "instant" : "smooth"') &&
    citationDrawerSource.includes('block: "center"'),
  "CitationDrawer sanitizes page text, formats match count, and auto-scrolls first <mark> honoring prefers-reduced-motion",
);
assert.ok(
  citationDrawerCss.includes(".highlightMissNotice") &&
    citationDrawerCss.includes("var(--caution-bg)") &&
    citationDrawerCss.includes("var(--caution)") &&
    citationDrawerCss.includes(".matchCountHit") &&
    citationDrawerCss.includes(".matchCountMiss"),
  "CitationDrawer.module.css styles highlight miss notice and match counts with Clarity Desk tokens",
);

// 10. PDF page bookmarks and Page text clipping helpers + StudyDesk badge invariants
{
  const now = 1_770_000_000_000;
  assert.equal(pdfBookmarkId("l1-handout", 34), "bookmark:l1-handout:p:34");
  assert.equal(pdfBookmarkId("l1-handout", 0), "bookmark:l1-handout:p:1");
  assert.equal(pdfBookmarkId("l1-handout", 12.9), "bookmark:l1-handout:p:12");
  const longDocId = "d".repeat(MAX_STUDY_ID_LENGTH + 40);
  const cappedBookmarkId = pdfBookmarkId(longDocId, 88);
  assert.ok(cappedBookmarkId.length <= MAX_STUDY_ID_LENGTH);
  assert.ok(cappedBookmarkId.endsWith(":p:88"));

  const bookmarkItem = buildPdfBookmarkItem({
    course: "pharmacokinetics",
    documentId: "l1-handout",
    page: 34,
    title: "Warfarin Dosing & INR Monitoring",
    now,
  });
  assert.equal(bookmarkItem.id, "bookmark:l1-handout:p:34");
  assert.equal(bookmarkItem.kind, "bookmark");
  assert.equal(bookmarkItem.title, "Warfarin Dosing & INR Monitoring");
  assert.ok(bookmarkItem.href && safeStudyLink(bookmarkItem.href));
  assert.equal(bookmarkItem.href, "/api/finals/pharmacokinetics/file/l1-handout#page=34");
  assert.deepEqual(bookmarkItem.sources, [
    {
      label: "Warfarin Dosing & INR Monitoring · p. 34",
      href: "/api/finals/pharmacokinetics/file/l1-handout#page=34",
    },
  ]);

  const parsedBookmark = parsePdfBookmark(bookmarkItem, "pharmacokinetics");
  assert.ok(parsedBookmark);
  assert.equal(parsedBookmark.documentId, "l1-handout");
  assert.equal(parsedBookmark.page, 34);
  assert.equal(parsePdfBookmark(bookmarkItem, "other-course"), null);
  assert.equal(parsePdfBookmark({ ...bookmarkItem, deleted: true }, "pharmacokinetics"), null);

  const secondBookmark = buildPdfBookmarkItem({
    course: "pharmacokinetics",
    documentId: "l1-handout",
    page: 12,
    title: "Warfarin Dosing & INR Monitoring",
    now: now + 500,
  });
  const thirdBookmark = buildPdfBookmarkItem({
    course: "pharmacokinetics",
    documentId: "l2-slides",
    page: 5,
    title: "Renal Dose Adjustments",
    now: now + 200,
  });
  const listed = listPdfBookmarks([bookmarkItem, secondBookmark, thirdBookmark], "pharmacokinetics");
  assert.deepEqual(
    listed.map((entry) => `${entry.documentId}:${entry.page}`),
    ["l1-handout:12", "l2-slides:5", "l1-handout:34"],
    "listPdfBookmarks sorts newest bookmarks first",
  );
  const counts = countBookmarksByDocument(listed);
  assert.equal(counts.get("l1-handout"), 2);
  assert.equal(counts.get("l2-slides"), 1);

  // Page text clipping to note and flashcard with body truncation and safe citation links
  const hugeExcerpt = "Boxed warning text. ".repeat(4000);
  const clippedNote = buildPdfClipItem({
    kind: "note",
    course: "pharmacokinetics",
    documentId: "l1-handout",
    page: 34,
    title: "Warfarin Dosing & INR Monitoring",
    text: hugeExcerpt,
    now,
  });
  assert.ok(clippedNote);
  assert.equal(clippedNote.kind, "note");
  assert.ok(clippedNote.id.startsWith("clip-note:"));
  assert.equal(clippedNote.title, "Warfarin Dosing & INR Monitoring · p. 34");
  assert.equal(clippedNote.body.length, MAX_STUDY_BODY_LENGTH);
  assert.ok(clippedNote.href && safeStudyLink(clippedNote.href));
  assert.deepEqual(clippedNote.sources, [
    {
      label: "Warfarin Dosing & INR Monitoring · p. 34",
      href: "/api/finals/pharmacokinetics/file/l1-handout#page=34",
    },
  ]);
  assert.equal(isClippedPdfNote(clippedNote), true);
  assert.equal(
    isClippedPdfNote({
      id: "mistake:q1",
      kind: "note",
      title: "Mistake note",
      body: "Remember loading dose",
      updatedAt: now,
    }),
    false,
    "mistake notes are excluded from clipped PDF notes",
  );

  const clippedCard = buildPdfClipItem({
    kind: "card",
    course: "pharmacokinetics",
    documentId: "l1-handout",
    page: 34,
    title: "Warfarin Dosing & INR Monitoring",
    text: "  Target INR is 2.0-3.0 for non-valvular AF.  ",
    now,
  });
  assert.ok(clippedCard);
  assert.equal(clippedCard.kind, "card");
  assert.ok(clippedCard.id.startsWith("clip-card:"));
  assert.equal(clippedCard.body, "Target INR is 2.0-3.0 for non-valvular AF.");
  assert.equal(clippedCard.dueAt, now);
  assert.equal(clippedCard.streak, 0);
  assert.equal(clippedCard.suspended, false);
  assert.deepEqual(clippedCard.sources, [
    {
      label: "Warfarin Dosing & INR Monitoring · p. 34",
      href: "/api/finals/pharmacokinetics/file/l1-handout#page=34",
    },
  ]);
  assert.equal(
    buildPdfClipItem({
      kind: "note",
      course: "pharmacokinetics",
      documentId: "l1-handout",
      page: 34,
      title: "Empty",
      text: "   \n\t  ",
      now,
    }),
    null,
  );

  // countStudyDeskBadge ignores bookmark items and stays focused on reviewable study items
  const badgeItems: StudyItem[] = [bookmarkItem, secondBookmark, clippedCard];
  assert.equal(
    countStudyDeskBadge(badgeItems, now),
    1,
    "countStudyDeskBadge counts due clipped card and ignores bookmark items",
  );
  assert.equal(
    countStudyDeskBadge([bookmarkItem, secondBookmark], now),
    0,
    "bookmarks alone do not inflate Study Desk badge count",
  );

  // Source assertions for CitationDrawer bookmark toggle & clip bar + API route schema
  assert.ok(
    citationDrawerSource.includes("aria-pressed={isBookmarked}") &&
      citationDrawerSource.includes("Save to Study Desk") &&
      citationDrawerSource.includes("Save as note") &&
      citationDrawerSource.includes("Save as flashcard"),
    "CitationDrawer exposes accessible bookmark toggle and Save to Study Desk clip bar",
  );
  const studyRouteSource = readFileSync(
    new URL("../app/api/finals/[course]/study/route.ts", import.meta.url),
    "utf8",
  );
  assert.ok(
    studyRouteSource.includes('"bookmark"'),
    "Study API route Zod schema accepts bookmark kind",
  );
}

console.log(
  "Citation drawer checks passed: links, labels, page clamp/totals, tabs, focus trap, PDF conditional/range responses, streaming verification, prefix listing, streaming PDF import, LRU caching, lazy page-text gating, width presets, page-input reset, error boundary isolation, retry recovery, loading shell, PUA normalization, miss notice, auto-scroll, PDF bookmarks, and Page text clipping.",
);
