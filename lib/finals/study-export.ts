import {
  isActiveMistakeNote,
  resolveMistakeCategoryBucket,
  sanitizeObjectiveIds,
  sanitizeStudySources,
} from "./mistake-notes";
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

export function formatCardsCsv(items: readonly StudyItem[]): string {
  const cards = activeExportableCards(items);
  const rows: string[][] = [["Front", "Back", "Sources", "Objectives"]];
  for (const card of cards) {
    rows.push([
      card.title.trim(),
      card.body.trim(),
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
      card.title.trim(),
      card.body.trim(),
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
