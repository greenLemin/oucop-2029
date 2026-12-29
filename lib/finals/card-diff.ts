export type CardDiffKind = "match" | "missing" | "extra";

export type CardDiffSegment = {
  kind: CardDiffKind;
  text: string;
};

export type CardDiffGranularity = "char" | "word";

export type CardDiffResult = {
  expectedText: string;
  typedText: string;
  exactMatch: boolean;
  granularity: CardDiffGranularity;
  segments: CardDiffSegment[];
  typedSegments: CardDiffSegment[];
  expectedSegments: CardDiffSegment[];
};

const CHAR_DIFF_MAX_LEN = 160;
const CHAR_DIFF_MAX_CELLS = 40_000;
const MULTILINE_WORD_THRESHOLD = 80;
const WORD_DIFF_MAX_TOKENS = 400;

export const TYPE_ANSWER_STORAGE_KEY = "oucop-finals-type-answer-mode";
const TYPE_ANSWER_CHANGE_EVENT = "oucop:type-answer-mode-change";

export function loadTypeAnswerMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(TYPE_ANSWER_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveTypeAnswerMode(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TYPE_ANSWER_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  window.dispatchEvent(new Event(TYPE_ANSWER_CHANGE_EVENT));
}

export function subscribeTypeAnswerMode(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === TYPE_ANSWER_STORAGE_KEY || event.key === null) onStoreChange();
  };
  window.addEventListener(TYPE_ANSWER_CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(TYPE_ANSWER_CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * Strips basic Markdown formatting from flashcard text while preserving
 * drug names, formulas, and underscore-containing identifiers (e.g. t_1/2, C_max).
 */
export function stripBasicMarkdown(input: string): string {
  if (!input) return "";
  let text = input.replace(/\r\n?/g, "\n");

  // Fenced code blocks: keep inner content
  text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, "$1");
  // Inline code: keep inner content
  text = text.replace(/`([^`\n]+)`/g, "$1");
  // Images ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Block/inline math delimiters $$...$$ and $...$ -> keep inner expression
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, "$1");
  text = text.replace(/\$([^$\n]+)\$/g, "$1");

  // Line-level prefixes: headings, blockquotes, list markers
  text = text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*[-*+]\s+/, "")
        .replace(/^\s*\d+[.)]\s+/, ""),
    )
    .join("\n");

  // Bold, italic, strikethrough
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  text = text.replace(/__([^_\n]+)__/g, "$1");
  text = text.replace(/~~([^~\n]+)~~/g, "$1");
  text = text.replace(/(^|[\s([{"'])\*([^*\n]+)\*(?=[\s)\]}"'.,;:!?]|$)/g, "$1$2");
  text = text.replace(/(^|[\s([{"'])_([^_\n]+)_(?=[\s)\]}"'.,;:!?]|$)/g, "$1$2");

  // Unescape basic Markdown backslash escapes
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!~>])/g, "$1");

  return text;
}

export function normalizeAnswerText(input: string): string {
  return stripBasicMarkdown(input).replace(/\s+/g, " ").trim();
}

function pushSegment(list: CardDiffSegment[], kind: CardDiffKind, text: string): void {
  if (!text) return;
  const last = list[list.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    list.push({ kind, text });
  }
}

function shouldUseWordGranularity(
  typedNorm: string,
  expectedNorm: string,
  expectedStripped: string,
): boolean {
  const hasMultipleLines = expectedStripped.trim().includes("\n");
  if (hasMultipleLines && expectedNorm.length > MULTILINE_WORD_THRESHOLD) return true;
  if (typedNorm.length > CHAR_DIFF_MAX_LEN || expectedNorm.length > CHAR_DIFF_MAX_LEN) {
    return true;
  }
  return typedNorm.length * expectedNorm.length > CHAR_DIFF_MAX_CELLS;
}

function tokenizeWords(text: string): string[] {
  return text.match(/\s+|\S+/g) ?? [];
}

function computeLcsPairs(
  typedTokens: readonly string[],
  expectedTokens: readonly string[],
): {
  segments: CardDiffSegment[];
  typedSegments: CardDiffSegment[];
  expectedSegments: CardDiffSegment[];
} {
  const m = typedTokens.length;
  const n = expectedTokens.length;

  // Guard against extreme token counts with a linear prefix/suffix fallback
  if (m > WORD_DIFF_MAX_TOKENS || n > WORD_DIFF_MAX_TOKENS) {
    let prefix = 0;
    while (
      prefix < m &&
      prefix < n &&
      typedTokens[prefix]!.toLowerCase() === expectedTokens[prefix]!.toLowerCase()
    ) {
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < m - prefix &&
      suffix < n - prefix &&
      typedTokens[m - 1 - suffix]!.toLowerCase() ===
        expectedTokens[n - 1 - suffix]!.toLowerCase()
    ) {
      suffix++;
    }
    const segments: CardDiffSegment[] = [];
    const typedSegments: CardDiffSegment[] = [];
    const expectedSegments: CardDiffSegment[] = [];
    for (let i = 0; i < prefix; i++) {
      pushSegment(segments, "match", expectedTokens[i]!);
      pushSegment(typedSegments, "match", typedTokens[i]!);
      pushSegment(expectedSegments, "match", expectedTokens[i]!);
    }
    for (let i = prefix; i < m - suffix; i++) {
      pushSegment(segments, "extra", typedTokens[i]!);
      pushSegment(typedSegments, "extra", typedTokens[i]!);
    }
    for (let j = prefix; j < n - suffix; j++) {
      pushSegment(segments, "missing", expectedTokens[j]!);
      pushSegment(expectedSegments, "missing", expectedTokens[j]!);
    }
    for (let k = suffix; k > 0; k--) {
      const tTok = typedTokens[m - k]!;
      const eTok = expectedTokens[n - k]!;
      pushSegment(segments, "match", eTok);
      pushSegment(typedSegments, "match", tTok);
      pushSegment(expectedSegments, "match", eTok);
    }
    return { segments, typedSegments, expectedSegments };
  }

  const typedLower = typedTokens.map((token) => token.toLowerCase());
  const expectedLower = expectedTokens.map((token) => token.toLowerCase());
  const cols = n + 1;
  const dp = new Uint16Array((m + 1) * cols);

  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * cols;
    const nextRowOffset = (i + 1) * cols;
    const tLow = typedLower[i]!;
    for (let j = n - 1; j >= 0; j--) {
      if (tLow === expectedLower[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const segments: CardDiffSegment[] = [];
  const typedSegments: CardDiffSegment[] = [];
  const expectedSegments: CardDiffSegment[] = [];

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (typedLower[i] === expectedLower[j]) {
      pushSegment(segments, "match", expectedTokens[j]!);
      pushSegment(typedSegments, "match", typedTokens[i]!);
      pushSegment(expectedSegments, "match", expectedTokens[j]!);
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      pushSegment(segments, "extra", typedTokens[i]!);
      pushSegment(typedSegments, "extra", typedTokens[i]!);
      i++;
    } else {
      pushSegment(segments, "missing", expectedTokens[j]!);
      pushSegment(expectedSegments, "missing", expectedTokens[j]!);
      j++;
    }
  }
  while (i < m) {
    pushSegment(segments, "extra", typedTokens[i]!);
    pushSegment(typedSegments, "extra", typedTokens[i]!);
    i++;
  }
  while (j < n) {
    pushSegment(segments, "missing", expectedTokens[j]!);
    pushSegment(expectedSegments, "missing", expectedTokens[j]!);
    j++;
  }

  return { segments, typedSegments, expectedSegments };
}

function lcsCharRatio(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  const diff = computeLcsPairs(Array.from(a), Array.from(b));
  let matched = 0;
  for (const seg of diff.segments) {
    if (seg.kind === "match") matched += seg.text.length;
  }
  return matched / maxLen;
}

function computeWordAlignedCharDiff(
  typedText: string,
  expectedText: string,
): {
  segments: CardDiffSegment[];
  typedSegments: CardDiffSegment[];
  expectedSegments: CardDiffSegment[];
} {
  const typedWords = tokenizeWords(typedText);
  const expectedWords = tokenizeWords(expectedText);

  if (typedWords.length <= 1 && expectedWords.length <= 1) {
    return computeLcsPairs(Array.from(typedText), Array.from(expectedText));
  }

  const wordDiff = computeLcsPairs(typedWords, expectedWords);

  // Refine adjacent extra/missing word hunks with character-level LCS when words are similar
  const segments: CardDiffSegment[] = [];
  const typedSegments: CardDiffSegment[] = [];
  const expectedSegments: CardDiffSegment[] = [];

  const raw = wordDiff.segments;
  let idx = 0;
  let typedPos = 0;
  let expectedPos = 0;

  while (idx < raw.length) {
    const seg = raw[idx]!;
    if (seg.kind === "match") {
      const typedSlice = typedText.slice(typedPos, typedPos + seg.text.length);
      const expectedSlice = expectedText.slice(expectedPos, expectedPos + seg.text.length);
      pushSegment(segments, "match", expectedSlice);
      pushSegment(typedSegments, "match", typedSlice);
      pushSegment(expectedSegments, "match", expectedSlice);
      typedPos += seg.text.length;
      expectedPos += seg.text.length;
      idx++;
      continue;
    }

    // Collect contiguous non-match hunk
    let extraText = "";
    let missingText = "";
    while (idx < raw.length && raw[idx]!.kind !== "match") {
      if (raw[idx]!.kind === "extra") {
        extraText += raw[idx]!.text;
        typedPos += raw[idx]!.text.length;
      } else {
        missingText += raw[idx]!.text;
        expectedPos += raw[idx]!.text.length;
      }
      idx++;
    }

    if (!extraText) {
      pushSegment(segments, "missing", missingText);
      pushSegment(expectedSegments, "missing", missingText);
      continue;
    }
    if (!missingText) {
      pushSegment(segments, "extra", extraText);
      pushSegment(typedSegments, "extra", extraText);
      continue;
    }

    const extraTokens = tokenizeWords(extraText);
    const missingTokens = tokenizeWords(missingText);
    let ei = 0;
    let mi = 0;
    while (ei < extraTokens.length && mi < missingTokens.length) {
      const eTok = extraTokens[ei]!;
      const mTok = missingTokens[mi]!;
      if (/^\s+$/.test(eTok) && /^\s+$/.test(mTok)) {
        pushSegment(segments, "match", mTok);
        pushSegment(typedSegments, "match", eTok);
        pushSegment(expectedSegments, "match", mTok);
        ei++;
        mi++;
        continue;
      }
      if (!/^\s+$/.test(eTok) && !/^\s+$/.test(mTok) && lcsCharRatio(eTok, mTok) >= 0.45) {
        const charDiff = computeLcsPairs(Array.from(eTok), Array.from(mTok));
        for (const s of charDiff.segments) pushSegment(segments, s.kind, s.text);
        for (const s of charDiff.typedSegments) pushSegment(typedSegments, s.kind, s.text);
        for (const s of charDiff.expectedSegments) pushSegment(expectedSegments, s.kind, s.text);
        ei++;
        mi++;
        continue;
      }
      break;
    }
    for (; ei < extraTokens.length; ei++) {
      pushSegment(segments, "extra", extraTokens[ei]!);
      pushSegment(typedSegments, "extra", extraTokens[ei]!);
    }
    for (; mi < missingTokens.length; mi++) {
      pushSegment(segments, "missing", missingTokens[mi]!);
      pushSegment(expectedSegments, "missing", missingTokens[mi]!);
    }
  }

  return { segments, typedSegments, expectedSegments };
}

/**
 * Compares a student's typed answer against a flashcard's Markdown body.
 * Normalization strips basic Markdown and collapses whitespace; matching is
 * case-insensitive while preserving original casing in output segments.
 */
export function compareCardAnswer(typed: string, expectedBody: string): CardDiffResult {
  const expectedStripped = stripBasicMarkdown(expectedBody);
  const expectedText = expectedStripped.replace(/\s+/g, " ").trim();
  const typedText = normalizeAnswerText(typed);

  const granularity: CardDiffGranularity = shouldUseWordGranularity(
    typedText,
    expectedText,
    expectedStripped,
  )
    ? "word"
    : "char";

  if (typedText.toLowerCase() === expectedText.toLowerCase()) {
    const segments: CardDiffSegment[] = expectedText
      ? [{ kind: "match", text: expectedText }]
      : [];
    const typedSegments: CardDiffSegment[] = typedText
      ? [{ kind: "match", text: typedText }]
      : [];
    return {
      expectedText,
      typedText,
      exactMatch: true,
      granularity,
      segments,
      typedSegments,
      expectedSegments: segments,
    };
  }

  const { segments, typedSegments, expectedSegments } =
    granularity === "word"
      ? computeLcsPairs(tokenizeWords(typedText), tokenizeWords(expectedText))
      : computeWordAlignedCharDiff(typedText, expectedText);

  return {
    expectedText,
    typedText,
    exactMatch: false,
    granularity,
    segments,
    typedSegments,
    expectedSegments,
  };
}
