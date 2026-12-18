import { studyCourseTitle, type StudyItem } from "./study-items";

export type ExportableStudyItem = StudyItem & {
  course: string;
  courseTitle?: string;
};

const KIND_LABELS: Record<StudyItem["kind"], string> = {
  note: "Note",
  card: "Flashcard",
  guide: "Study Guide",
  quiz: "Quiz",
  plan: "Study Plan",
};

function sanitizeTag(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9_:/-]/g, "");
}

export function escapeCsvField(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (/[",\n]/.test(normalized)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

export function exportStudyMarkdown(
  items: ExportableStudyItem[],
  options?: { heading?: string; origin?: string },
): string {
  const heading = options?.heading?.trim() || "Study Notebook";
  const origin = options?.origin?.replace(/\/+$/, "") || "";
  const exportedDate = new Date().toISOString().slice(0, 10);

  const lines: string[] = [
    `# ${heading}`,
    "",
    `_Exported ${exportedDate} · ${items.length} ${items.length === 1 ? "item" : "items"}_`,
  ];

  for (const item of items) {
    const courseLabel = item.courseTitle || studyCourseTitle(item.course);
    const kindLabel = KIND_LABELS[item.kind] ?? item.kind;
    const meta = [courseLabel, kindLabel, item.category?.trim()].filter(Boolean).join(" · ");
    const title = item.title.trim() || `Untitled ${kindLabel}`;
    const body = item.body.trim();

    lines.push("", "---", "", `## ${title}`, "", `*${meta}*`);

    if (item.kind === "card") {
      lines.push("", `**Front:** ${title}`);
      if (body) lines.push("", `**Back:** ${body}`);
    } else if (body) {
      lines.push("", body);
    }

    if (item.sources?.length) {
      lines.push("", "**Sources:**");
      for (const source of item.sources) {
        const href = source.href.startsWith("/") && origin ? origin + source.href : source.href;
        const label = source.label.trim() || "Source";
        lines.push(`- [${label}](${href})`);
      }
    }

    if (item.href) {
      const href = item.href.startsWith("/") && origin ? origin + item.href : item.href;
      lines.push("", `[Open in app](${href})`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

export function exportAnkiCsv(items: ExportableStudyItem[]): string {
  const rows: string[] = ["Front,Back,Tags"];

  for (const item of items) {
    const front = item.title.trim() || "Untitled";
    const backParts: string[] = [];
    if (item.body.trim()) backParts.push(item.body.trim());
    if (item.sources?.length) {
      const sourceText = item.sources
        .map((s) => s.label.trim())
        .filter(Boolean)
        .join("; ");
      if (sourceText) backParts.push(`Sources: ${sourceText}`);
    }
    const back = backParts.join("\n\n");

    const tags = new Set<string>();
    const courseTag = sanitizeTag(item.course);
    if (courseTag) tags.add(courseTag);
    const kindTag = sanitizeTag(item.kind);
    if (kindTag) tags.add(kindTag);
    if (item.category) {
      const catTag = sanitizeTag(item.category);
      if (catTag) tags.add(catTag);
    }
    for (const objId of item.objectiveIds ?? []) {
      const objTag = sanitizeTag(objId);
      if (objTag) tags.add(objTag);
    }

    rows.push(
      [
        escapeCsvField(front),
        escapeCsvField(back),
        escapeCsvField([...tags].join(" ")),
      ].join(","),
    );
  }

  return rows.join("\r\n") + "\r\n";
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
