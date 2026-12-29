import { sanitizeObjectiveIds } from "./mistake-notes";
import type { StudyItem } from "./study-items";
import { DEFAULT_CARD_EASE } from "./study-plan";

export const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_IMPORT_CARDS = 500;
export const MAX_IMPORT_TITLE_LENGTH = 4000;
export const MAX_IMPORT_BODY_LENGTH = 65000;

export type ImportDelimiter = "auto" | "\t" | "," | ";";
export type ResolvedDelimiter = "\t" | "," | ";";

export type ColumnMapping = {
  front: number;
  back: number;
  objectives: number | null;
};

export type ImportRowStatus = "ready" | "duplicate" | "invalid";
export type ImportRowInvalidReason = "missing-front" | "missing-back";

export type ParsedImportRow = {
  rowNumber: number;
  front: string;
  back: string;
  objectiveIds: string[];
  status: ImportRowStatus;
  invalidReason?: ImportRowInvalidReason;
  isDuplicate: boolean;
  duplicateSource?: "existing" | "file";
};

export type StudyCardImportResult = {
  delimiter: ResolvedDelimiter;
  hasHeader: boolean;
  columnCount: number;
  headers: string[];
  mapping: ColumnMapping;
  rows: ParsedImportRow[];
  readyRows: ParsedImportRow[];
  importableRows: ParsedImportRow[];
  readyCount: number;
  duplicateCount: number;
  skippedDuplicateCount: number;
  invalidCount: number;
  missingFrontCount: number;
  missingBackCount: number;
  exceedsMaxCards: boolean;
  truncatedReadyCount: number;
};

export type ParseStudyCardImportOptions = {
  delimiter?: ImportDelimiter;
  skipDuplicates?: boolean;
  existingItems?: readonly StudyItem[];
  columnMapping?: Partial<ColumnMapping>;
  maxCards?: number;
};

const CANDIDATE_DELIMITERS: readonly ResolvedDelimiter[] = ["\t", ",", ";"];

const FRONT_HEADERS = new Set(["front", "question", "prompt", "term"]);
const BACK_HEADERS = new Set(["back", "answer", "definition", "explanation"]);
const SOURCE_HEADERS = new Set(["sources", "source"]);
const OBJECTIVE_HEADERS = new Set(["objectives", "objective", "tags", "tag"]);

export function stripUtf8Bom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function normalizeCardFront(front: string): string {
  return front.trim().toLowerCase().replace(/\s+/g, " ");
}

export function decodeCardText(value: string, maxLength: number): string {
  if (!value) return "";
  const normalized = value
    .replace(/\r\n?/g, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .trim();
  if (normalized.length <= maxLength) return normalized;
  return normalized.slice(0, maxLength).trimEnd();
}

export function parseObjectiveTagsCell(value: string): string[] {
  if (!value) return [];
  const raw = value
    .replace(/<br\s*\/?>/gi, " ")
    .split(/[;,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return sanitizeObjectiveIds(raw) ?? [];
}

/**
 * RFC 4180 delimited text parser supporting quoted multi-line fields,
 * escaped double quotes (""), and CRLF / LF / CR line endings.
 */
export function parseDelimitedRows(
  rawText: string,
  delimiter: ResolvedDelimiter,
): string[][] {
  const text = stripUtf8Bom(rawText);
  if (!text) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  const pushRow = () => {
    row.push(field);
    field = "";
    if (row.some((cell) => cell.trim().length > 0)) {
      rows.push(row);
    }
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else if (ch === "\r") {
        field += "\n";
        if (text[i + 1] === "\n") i++;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      pushRow();
    } else if (ch === "\n") {
      pushRow();
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    pushRow();
  }

  return rows;
}

export function detectDelimiter(rawText: string): ResolvedDelimiter {
  const text = stripUtf8Bom(rawText);
  if (!text.trim()) return "\t";

  // Take a bounded sample to keep auto-detection fast on large files.
  const sample = text.length > 16_384 ? text.slice(0, 16_384) : text;

  let bestDelimiter: ResolvedDelimiter = "\t";
  let bestScore = -1;

  for (let idx = 0; idx < CANDIDATE_DELIMITERS.length; idx++) {
    const candidate = CANDIDATE_DELIMITERS[idx]!;
    const rows = parseDelimitedRows(sample, candidate).slice(0, 20);
    if (!rows.length) continue;

    const multiColRows = rows.filter((r) => r.length >= 2);
    if (!multiColRows.length) continue;

    const counts = new Map<number, number>();
    for (const r of multiColRows) {
      counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
    }
    let modeFreq = 0;
    for (const freq of counts.values()) {
      if (freq > modeFreq) modeFreq = freq;
    }

    const multiRatio = multiColRows.length / rows.length;
    const consistency = modeFreq / multiColRows.length;
    // Favor delimiters that split more rows consistently; slight tie-break for tab > comma > semicolon.
    const priorityBonus = (CANDIDATE_DELIMITERS.length - idx) * 0.001;
    const score = multiRatio * 10 + consistency * 5 + Math.min(multiColRows.length, 20) * 0.1 + priorityBonus;

    if (score > bestScore) {
      bestScore = score;
      bestDelimiter = candidate;
    }
  }

  return bestDelimiter;
}

function detectHeaderAndMapping(rows: readonly string[][]): {
  hasHeader: boolean;
  headers: string[];
  columnCount: number;
  mapping: ColumnMapping;
} {
  let columnCount = 0;
  for (const row of rows) {
    if (row.length > columnCount) columnCount = row.length;
  }

  const firstRow = rows[0] ?? [];
  const normalizedFirst = firstRow.map((cell) => cell.trim().toLowerCase());

  let frontIdx = -1;
  let backIdx = -1;
  let objectivesIdx: number | null = null;
  let sourceIdx = -1;

  for (let i = 0; i < normalizedFirst.length; i++) {
    const label = normalizedFirst[i]!;
    if (frontIdx === -1 && FRONT_HEADERS.has(label)) {
      frontIdx = i;
    } else if (backIdx === -1 && BACK_HEADERS.has(label)) {
      backIdx = i;
    } else if (sourceIdx === -1 && SOURCE_HEADERS.has(label)) {
      sourceIdx = i;
    } else if (objectivesIdx === null && OBJECTIVE_HEADERS.has(label)) {
      objectivesIdx = i;
    }
  }

  const hasHeader = frontIdx !== -1 && backIdx !== -1;

  if (hasHeader) {
    const headers = Array.from({ length: columnCount }, (_, i) => {
      const raw = firstRow[i]?.trim();
      return raw || `Column ${i + 1}`;
    });
    return {
      hasHeader: true,
      headers,
      columnCount,
      mapping: {
        front: frontIdx,
        back: backIdx,
        objectives: objectivesIdx,
      },
    };
  }

  const headers = Array.from({ length: columnCount }, (_, i) => `Column ${i + 1}`);
  const defaultObjectives = columnCount === 3 ? 2 : columnCount >= 4 ? 3 : null;
  return {
    hasHeader: false,
    headers,
    columnCount,
    mapping: {
      front: 0,
      back: columnCount > 1 ? 1 : 0,
      objectives: defaultObjectives,
    },
  };
}

function clampColumnIndex(index: number | undefined, columnCount: number, fallback: number): number {
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return fallback;
  if (columnCount === 0) return 0;
  return index < columnCount ? index : fallback;
}

export function validateImportFileSize(byteSize: number): string | null {
  if (byteSize > MAX_IMPORT_FILE_BYTES) {
    return "File is larger than the 2 MB limit. Split it into smaller files and try again.";
  }
  return null;
}

export function parseStudyCardImport(
  rawText: string,
  options: ParseStudyCardImportOptions = {},
): StudyCardImportResult {
  const skipDuplicates = options.skipDuplicates ?? true;
  const maxCards = options.maxCards ?? MAX_IMPORT_CARDS;
  const requestedDelimiter = options.delimiter ?? "auto";
  const delimiter: ResolvedDelimiter =
    requestedDelimiter === "auto" ? detectDelimiter(rawText) : requestedDelimiter;

  const parsedRows = parseDelimitedRows(rawText, delimiter);
  if (!parsedRows.length) {
    return {
      delimiter,
      hasHeader: false,
      columnCount: 0,
      headers: [],
      mapping: { front: 0, back: 1, objectives: null },
      rows: [],
      readyRows: [],
      importableRows: [],
      readyCount: 0,
      duplicateCount: 0,
      skippedDuplicateCount: 0,
      invalidCount: 0,
      missingFrontCount: 0,
      missingBackCount: 0,
      exceedsMaxCards: false,
      truncatedReadyCount: 0,
    };
  }

  const detected = detectHeaderAndMapping(parsedRows);
  const effectiveMapping: ColumnMapping = {
    front: clampColumnIndex(options.columnMapping?.front, detected.columnCount, detected.mapping.front),
    back:
      detected.columnCount > 1
        ? clampColumnIndex(options.columnMapping?.back, detected.columnCount, detected.mapping.back)
        : 1,
    objectives:
      options.columnMapping && "objectives" in options.columnMapping
        ? options.columnMapping.objectives !== null &&
          options.columnMapping.objectives !== undefined &&
          options.columnMapping.objectives >= 0 &&
          options.columnMapping.objectives < detected.columnCount
          ? options.columnMapping.objectives
          : null
        : detected.mapping.objectives,
  };

  const existingFronts = new Set<string>();
  for (const item of options.existingItems ?? []) {
    if (item.kind !== "card" || item.deleted || item.suspended) continue;
    const normalized = normalizeCardFront(item.title);
    if (normalized) existingFronts.add(normalized);
  }

  const seenInFile = new Set<string>();
  const dataRows = detected.hasHeader ? parsedRows.slice(1) : parsedRows;
  const rows: ParsedImportRow[] = [];
  const readyRows: ParsedImportRow[] = [];
  let duplicateCount = 0;
  let skippedDuplicateCount = 0;
  let missingFrontCount = 0;
  let missingBackCount = 0;

  for (let i = 0; i < dataRows.length; i++) {
    const cells = dataRows[i]!;
    const rowNumber = detected.hasHeader ? i + 2 : i + 1;
    const rawFront = cells[effectiveMapping.front] ?? "";
    const rawBack = cells[effectiveMapping.back] ?? "";
    const rawObjectives =
      effectiveMapping.objectives !== null ? (cells[effectiveMapping.objectives] ?? "") : "";

    const front = decodeCardText(rawFront, MAX_IMPORT_TITLE_LENGTH);
    const back = decodeCardText(rawBack, MAX_IMPORT_BODY_LENGTH);
    const objectiveIds = parseObjectiveTagsCell(rawObjectives);

    if (!front) {
      missingFrontCount++;
      rows.push({
        rowNumber,
        front: "",
        back,
        objectiveIds,
        status: "invalid",
        invalidReason: "missing-front",
        isDuplicate: false,
      });
      continue;
    }

    if (!back) {
      missingBackCount++;
      rows.push({
        rowNumber,
        front,
        back: "",
        objectiveIds,
        status: "invalid",
        invalidReason: "missing-back",
        isDuplicate: false,
      });
      continue;
    }

    const normalizedFront = normalizeCardFront(front);
    let duplicateSource: "existing" | "file" | undefined;
    if (existingFronts.has(normalizedFront)) {
      duplicateSource = "existing";
    } else if (seenInFile.has(normalizedFront)) {
      duplicateSource = "file";
    }
    seenInFile.add(normalizedFront);

    const isDuplicate = duplicateSource !== undefined;
    if (isDuplicate) duplicateCount++;

    if (isDuplicate && skipDuplicates) {
      skippedDuplicateCount++;
      rows.push({
        rowNumber,
        front,
        back,
        objectiveIds,
        status: "duplicate",
        isDuplicate: true,
        duplicateSource,
      });
      continue;
    }

    const readyRow: ParsedImportRow = {
      rowNumber,
      front,
      back,
      objectiveIds,
      status: "ready",
      isDuplicate,
      duplicateSource,
    };
    rows.push(readyRow);
    readyRows.push(readyRow);
  }

  const exceedsMaxCards = readyRows.length > maxCards;
  const importableRows = exceedsMaxCards ? readyRows.slice(0, maxCards) : readyRows;
  const truncatedReadyCount = Math.max(0, readyRows.length - importableRows.length);

  return {
    delimiter,
    hasHeader: detected.hasHeader,
    columnCount: detected.columnCount,
    headers: detected.headers,
    mapping: effectiveMapping,
    rows,
    readyRows,
    importableRows,
    readyCount: readyRows.length,
    duplicateCount,
    skippedDuplicateCount,
    invalidCount: missingFrontCount + missingBackCount,
    missingFrontCount,
    missingBackCount,
    exceedsMaxCards,
    truncatedReadyCount,
  };
}

export function delimiterLabel(delimiter: ResolvedDelimiter): string {
  switch (delimiter) {
    case "\t":
      return "Tab";
    case ",":
      return "Comma";
    case ";":
      return "Semicolon";
  }
}

export function buildImportedCardItems(
  rows: readonly ParsedImportRow[],
  options: {
    now?: number;
    maxCards?: number;
    createId?: (index: number) => string;
  } = {},
): StudyItem[] {
  const now = options.now ?? Date.now();
  const maxCards = options.maxCards ?? MAX_IMPORT_CARDS;
  const createId =
    options.createId ??
    ((index: number) => {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return `card:${crypto.randomUUID()}`;
      }
      return `card:${now}-${index}-${Math.random().toString(36).slice(2, 10)}`;
    });

  const validRows = rows.filter((row) => row.status === "ready").slice(0, maxCards);
  return validRows.map((row, index) => {
    const objectiveIds = sanitizeObjectiveIds(row.objectiveIds);
    const item: StudyItem = {
      id: createId(index),
      kind: "card",
      title: row.front.slice(0, MAX_IMPORT_TITLE_LENGTH),
      body: row.back.slice(0, MAX_IMPORT_BODY_LENGTH),
      streak: 0,
      ease: DEFAULT_CARD_EASE,
      intervalDays: 0,
      lapses: 0,
      updatedAt: now,
    };
    if (objectiveIds?.length) {
      item.objectiveIds = objectiveIds;
    }
    return item;
  });
}
