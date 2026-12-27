export type StreamingMarkdownBlocks = {
  completed: string[];
  tail: string;
};

const BLANK_LINE_RE = /^[ \t]*$/;
const BACKTICK_FENCE_OPEN_RE = /^[ \t]*(`{3,})[^`]*$/;
const TILDE_FENCE_OPEN_RE = /^[ \t]*(~{3,}).*$/;
const TABLE_DELIMITER_RE =
  /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;
const LIST_ITEM_START_RE = /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]+|$)/;
const INDENTED_CONTINUATION_RE = /^(?: {2,}|\t)/;
const INDENTED_CODE_LINE_RE = /^(?: {4}|\t)/;

function isClosingFence(
  line: string,
  fenceChar: "`" | "~",
  fenceLength: number,
): boolean {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  let count = 0;
  while (i < line.length && line[i] === fenceChar) {
    count += 1;
    i += 1;
  }
  if (count < fenceLength) return false;
  while (i < line.length) {
    if (line[i] !== " " && line[i] !== "\t") return false;
    i += 1;
  }
  return true;
}

/**
 * Deterministically partition streaming Markdown text into stable completed
 * prefix blocks and one mutable tail block at top-level blank-line boundaries
 * outside open code fences, `$$` math blocks, GFM tables, list blocks, and
 * indented code blocks.
 */
export function splitStreamingMarkdownBlocks(
  text: string,
): StreamingMarkdownBlocks {
  if (!text) return { completed: [], tail: "" };

  const completed: string[] = [];
  let fenceChar: "" | "`" | "~" = "";
  let fenceLength = 0;
  let inMath = false;
  let inTable = false;
  let prevLineHadPipe = false;
  let blockStart = 0;
  let hasNonBlankInBlock = false;
  let blockHasList = false;
  let blockInIndentedCode = false;
  let pendingSplitEnd = -1;

  const len = text.length;
  let pos = 0;

  while (pos < len) {
    const lineStart = pos;
    const nlIndex = text.indexOf("\n", pos);
    const rawLineEnd = nlIndex === -1 ? len : nlIndex;
    const lineEnd =
      rawLineEnd > lineStart && text.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const line = text.slice(lineStart, lineEnd);
    pos = nlIndex === -1 ? len : nlIndex + 1;

    if (BLANK_LINE_RE.test(line)) {
      if (fenceChar !== "" || inMath) {
        continue;
      }
      inTable = false;
      prevLineHadPipe = false;
      if (hasNonBlankInBlock && pendingSplitEnd === -1) {
        pendingSplitEnd = lineStart;
      }
      continue;
    }

    if (pendingSplitEnd !== -1) {
      const continuesList =
        blockHasList &&
        (LIST_ITEM_START_RE.test(line) ||
          INDENTED_CONTINUATION_RE.test(line));
      const continuesIndentedCode =
        blockInIndentedCode && INDENTED_CODE_LINE_RE.test(line);
      if (!continuesList && !continuesIndentedCode) {
        const block = text.slice(blockStart, pendingSplitEnd).trimEnd();
        if (block.length > 0) {
          completed.push(block);
        }
        blockStart = lineStart;
        hasNonBlankInBlock = false;
        blockHasList = false;
        blockInIndentedCode = false;
      }
      pendingSplitEnd = -1;
    }

    if (!hasNonBlankInBlock) {
      blockStart = lineStart;
      hasNonBlankInBlock = true;
    }

    if (fenceChar !== "") {
      if (isClosingFence(line, fenceChar, fenceLength)) {
        fenceChar = "";
        fenceLength = 0;
      }
      continue;
    }

    if (inMath) {
      if (/\$\$\s*$/.test(line)) {
        inMath = false;
      }
      continue;
    }

    const backtickOpen = BACKTICK_FENCE_OPEN_RE.exec(line);
    if (backtickOpen) {
      fenceChar = "`";
      fenceLength = backtickOpen[1].length;
      inTable = false;
      prevLineHadPipe = false;
      continue;
    }

    const tildeOpen = TILDE_FENCE_OPEN_RE.exec(line);
    if (tildeOpen) {
      fenceChar = "~";
      fenceLength = tildeOpen[1].length;
      inTable = false;
      prevLineHadPipe = false;
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.startsWith("$$")) {
      // Only an unmatched `$$` opener starts a multi-line math block. Single-line
      // `$$...$$` with trailing prose/punctuation is already closed.
      if (trimmed === "$$" || trimmed.indexOf("$$", 2) === -1) {
        inMath = true;
        inTable = false;
        prevLineHadPipe = false;
      }
      continue;
    }

    if (LIST_ITEM_START_RE.test(line)) {
      blockHasList = true;
    }
    blockInIndentedCode = INDENTED_CODE_LINE_RE.test(line);

    if (prevLineHadPipe && TABLE_DELIMITER_RE.test(line)) {
      inTable = true;
    } else if (inTable) {
      inTable = line.includes("|");
    }
    prevLineHadPipe = line.includes("|");
  }

  return {
    completed,
    tail: hasNonBlankInBlock ? text.slice(blockStart) : "",
  };
}
