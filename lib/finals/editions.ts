import editions from "../../data/edition-pages.json";
import type { CourseData, Document } from "./types";

type Edition = { before: string; after: string; files: Record<string,string>; texts: Record<string,string[]> };
export function edition(course: string): Edition | undefined {
  return Object.hasOwn(editions, course) ? editions[course as keyof typeof editions] : undefined;
}

export function editionFile(course: string, doc: Document) {
  if (edition(course)?.files[doc.id] === doc.sha256)
    return "/finals/editions/" + doc.sha256 + "/" + encodeURIComponent(doc.file);
}

// Page templates reference question fields to avoid shipping a second copy
// of the same text in the Worker. Keep physical PDF page boundaries intact.
export function editionPages(data: CourseData, update: Edition) {
  const pages = data.pages.filter(p => p.documentId === "l6-slides")
    .map(p => ({ documentId: p.documentId, page: p.page, text: p.text, purpose: "teaching" as const }));
  return [...pages, ...Object.entries(update.texts).flatMap(([documentId, texts]) => {
    const questions = data.exams["V" + (Number(documentId.slice(6,7)) + 5)];
    const purpose = documentId.endsWith("-key") ? "key" as const : "practice" as const;
    return texts.map((template, i) => ({ documentId, page: i+1, purpose,
      text: template.replace(/§(\d+)_(\d+)§/g, (_, row, field) => {
        const q = questions[Number(row)];
        return [q.stem.split(" Oral MME factors for this exam")[0], q.rationale, ...q.options][Number(field)].replace(/\s+/g," ").trim();
      }),
    }));
  })];
}
