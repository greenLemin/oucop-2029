import {
  isActiveMistakeNote,
  resolveMistakeCategoryBucket,
  sanitizeObjectiveIds,
  sanitizeStudySources,
} from "./mistake-notes";
import { formatOcclusionCardBack, formatOcclusionCardFront } from "./occlusion";
import type { StudyItem } from "./study-items";

const FORMULA_PREFIX_RX = /^[\s]*[=+\-@]/;

export function neutralizeFormulaCell(value: string): string {
  if (!value) return "";
  return FORMULA_PREFIX_RX.test(value) ? `'${value}` : value;
}

export function escapeCsvCell(value: string): string {
  const safe = neutralizeFormulaCell(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function escapeTsvCell(value: string): string {
  const collapsed = value
    .replace(/\t+/g, " ")
    .replace(/\r\n|\r|\n/g, "<br>");
  return neutralizeFormulaCell(collapsed);
}

function sourceLabels(item: StudyItem): string[] {
  const safe = sanitizeStudySources(item.sources);
  if (!safe?.length) return [];
  return safe.map((source) => source.label.trim()).filter(Boolean);
}

function objectiveTags(item: StudyItem): string[] {
  return sanitizeObjectiveIds(item.objectiveIds) ?? [];
}

function activeExportableCards(items: readonly StudyItem[]): StudyItem[] {
  return items.filter((item) => item.kind === "card" && !item.deleted && !item.suspended);
}

const CITATION_TOKEN_RX = /\[(?:\s*S\d+\s*(?:[,\s]+\s*S\d+\s*)*)\]/gi;
const LATEX_REPLACEMENTS: ReadonlyArray<[RegExp, string]> = [
  [/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, "$1"],
  [/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, "$1 / $2"],
  [/\\times\b/g, "×"],
  [/\\cdot\b/g, "·"],
  [/\\pm\b/g, "±"],
  [/\\leq?\b/g, "≤"],
  [/\\geq?\b/g, "≥"],
  [/\\neq?\b/g, "≠"],
  [/\\approx\b/g, "≈"],
  [/\\(?:rightarrow|to)\b/g, "→"],
  [/\\leftarrow\b/g, "←"],
  [/\\infty\b/g, "∞"],
  [/\\alpha\b/g, "α"],
  [/\\beta\b/g, "β"],
  [/\\gamma\b/g, "γ"],
  [/\\delta\b/g, "δ"],
  [/\\Delta\b/g, "Δ"],
  [/\\lambda\b/g, "λ"],
  [/\\mu\b/g, "μ"],
  [/\\sigma\b/g, "σ"],
  [/\\tau\b/g, "τ"],
];

function cleanLatexMath(expr: string): string {
  let out = expr.trim();
  for (let pass = 0; pass < 2; pass++) {
    for (const [pattern, replacement] of LATEX_REPLACEMENTS) {
      out = out.replace(pattern, replacement);
    }
  }
  out = out
    .replace(/\\left|\\right/g, "")
    .replace(/([_^])\{([^{}]+)\}/g, "$1$2")
    .replace(/\\([%$&#_{}])/g, "$1")
    .replace(/ {2,}/g, " ")
    .trim();
  return out;
}

export function normalizeCardExportText(value: string): string {
  if (!value) return "";
  let out = value.replace(/\r\n?/g, "\n");
  // Remove fenced code delimiters while keeping code content.
  out = out.replace(/^[ \t]*```[^\n]*\n?/gm, "");
  // Strip markdown links whose label is only a citation token, then unwrap remaining links.
  out = out.replace(
    /\[(?:\s*S\d+\s*(?:[,\s]+\s*S\d+\s*)*)\]\([^)\n]+\)/gi,
    "",
  );
  out = out.replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, "$1");
  // Strip inline citation markers like [S1] or [S1, S2].
  out = out.replace(CITATION_TOKEN_RX, "");
  // Unwrap display and inline LaTeX math into readable text.
  out = out.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) => cleanLatexMath(expr));
  out = out.replace(/\\\[([\s\S]+?)\\\]/g, (_m, expr: string) => cleanLatexMath(expr));
  out = out.replace(/\\\(([\s\S]+?)\\\)/g, (_m, expr: string) => cleanLatexMath(expr));
  out = out.replace(
    /(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g,
    (_m, expr: string) => cleanLatexMath(expr),
  );
  // Strip inline code backticks.
  out = out.replace(/`([^`\n]+)`/g, "$1");
  // Strip block-level heading, blockquote, and unordered list prefixes.
  out = out.replace(/^[ ]{0,3}#{1,6}[ ]+/gm, "");
  out = out.replace(/^[ ]{0,3}>[ ]?/gm, "");
  out = out.replace(/^[ ]{0,3}[-*+][ ]+/gm, "");
  // Strip emphasis and strikethrough markers without touching math underscores like k_e or V_d.
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  out = out.replace(/(?<![\w])__([^_\n]+)__(?![\w])/g, "$1");
  out = out.replace(/~~([^~\n]+)~~/g, "$1");
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
  out = out.replace(/(?<![\w])_([^_\n]+)_(?![\w])/g, "$1");
  // Unescape common Markdown backslash escapes.
  out = out.replace(/\\([*_`[\]()#+\-.!>~])/g, "$1");
  // Clean spacing left behind by stripped citations while preserving tabs and newlines.
  out = out
    .replace(/ +([,.;:?!])/g, "$1")
    .replace(/ {2,}/g, " ")
    .replace(/[ ]+\n/g, "\n")
    .replace(/\n[ ]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out;
}

export function formatCardsCsv(items: readonly StudyItem[]): string {
  const cards = activeExportableCards(items);
  const rows: string[][] = [["Front", "Back", "Sources", "Objectives"]];
  for (const card of cards) {
    rows.push([
      normalizeCardExportText(card.occlusion ? formatOcclusionCardFront(card) : card.title),
      normalizeCardExportText(card.occlusion ? formatOcclusionCardBack(card) : card.body),
      sourceLabels(card).join("; "),
      objectiveTags(card).join("; "),
    ]);
  }
  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
}

export function formatCardsAnkiTsv(items: readonly StudyItem[]): string {
  const cards = activeExportableCards(items);
  const rows: string[][] = [["Front", "Back", "Sources", "Objectives"]];
  for (const card of cards) {
    rows.push([
      normalizeCardExportText(card.occlusion ? formatOcclusionCardFront(card) : card.title),
      normalizeCardExportText(card.occlusion ? formatOcclusionCardBack(card) : card.body),
      sourceLabels(card).join("; "),
      objectiveTags(card).join(" "),
    ]);
  }
  return rows.map((row) => row.map(escapeTsvCell).join("\t")).join("\n");
}

export function formatMistakeNotesCsv(items: readonly StudyItem[]): string {
  const notes = items.filter(isActiveMistakeNote);
  const rows: string[][] = [["Question", "Category", "Note", "Sources", "Objectives", "Updated"]];
  for (const note of notes) {
    const updatedDate = note.updatedAt ? new Date(note.updatedAt) : null;
    const updatedIso =
      updatedDate && Number.isFinite(updatedDate.getTime())
        ? updatedDate.toISOString().slice(0, 10)
        : "";
    rows.push([
      note.title.trim(),
      resolveMistakeCategoryBucket(note.category),
      note.body.trim(),
      sourceLabels(note).join("; "),
      objectiveTags(note).join("; "),
      updatedIso,
    ]);
  }
  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
}

export function formatMistakeNotesMarkdown(
  items: readonly StudyItem[],
  options: { course: string; filter?: string },
): string {
  const notes = items.filter(isActiveMistakeNote);
  const courseLabel = options.course.trim() || "Course";
  const filterLabel = options.filter?.trim();
  const lines: string[] = [`# ${courseLabel} — Mistake Notes`];
  const metaParts: string[] = [];
  if (filterLabel && filterLabel !== "All") {
    metaParts.push(`Filter: ${filterLabel}`);
  }
  metaParts.push(`${notes.length} ${notes.length === 1 ? "note" : "notes"}`);
  lines.push("", `_${metaParts.join(" · ")}_`, "");

  notes.forEach((note, index) => {
    const title = note.title.trim().replace(/\r?\n+/g, " ") || `Mistake note ${index + 1}`;
    const category = resolveMistakeCategoryBucket(note.category);
    const sources = sourceLabels(note);
    const objectives = objectiveTags(note);
    const updatedDate = note.updatedAt ? new Date(note.updatedAt) : null;
    const updatedIso =
      updatedDate && Number.isFinite(updatedDate.getTime())
        ? updatedDate.toISOString().slice(0, 10)
        : "";

    lines.push(`## ${title}`, "");
    lines.push(`- **Category:** ${category}`);
    if (updatedIso) {
      lines.push(`- **Updated:** ${updatedIso}`);
    }
    if (sources.length) {
      lines.push(`- **Sources:** ${sources.join("; ")}`);
    }
    if (objectives.length) {
      lines.push(`- **Objectives:** ${objectives.join(", ")}`);
    }
    if (note.body.trim()) {
      lines.push("", note.body.trim());
    }
    if (index < notes.length - 1) {
      lines.push("", "---", "");
    }
  });

  return lines.join("\n").trimEnd() + "\n";
}

function slugPart(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function buildExportFilename(
  course: string,
  kind: "cards" | "notes",
  ext: "tsv" | "csv" | "md",
  filter?: string,
): string {
  const courseSlug = slugPart(course) || "course";
  const base = kind === "cards" ? "review-cards" : "mistake-notes";
  const filterSlug = filter && filter !== "All" ? slugPart(filter) : "";
  return filterSlug ? `${courseSlug}-${base}-${filterSlug}.${ext}` : `${courseSlug}-${base}.${ext}`;
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
