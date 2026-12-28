import type { StudyItem } from "@/lib/finals/study-items";
import { listMistakeNotes } from "@/lib/finals/mistake-notes";
import { stripCitationMarkers } from "@/lib/chat/citations";

export type StudySuggestion = { label: string; prompt: string; reason: string; mode: "ask" | "quiz" };

const clean = (title: string) => stripCitationMarkers(title).replace(/\s+/g, " ").trim().slice(0, 140);

/** One suggestion drawn only from the student's own saved study items. */
export function studySuggestion(items: readonly StudyItem[], now: number): StudySuggestion | undefined {
  const live = items.filter((item) => !item.deleted && !item.suspended && item.title.trim());
  const mistakes = listMistakeNotes(items).map((entry) => entry.item).filter((item) => item.title.trim());
  if (mistakes.length) {
    const topics = mistakes.slice(0, 3).map((item) =>
      [clean(item.title), item.category?.trim(), clean(item.body ?? "")].filter(Boolean).join(" — "));
    return {
      label: "Review my saved mistakes", mode: "ask",
      prompt: `Help me review these saved mistakes and give me one new question on the same ideas:\n${topics.map((t) => `- ${t}`).join("\n")}`,
      reason: `Based on ${mistakes.length} saved mistake ${mistakes.length === 1 ? "note" : "notes"} in Study desk.`,
    };
  }
  const due = live
    .filter((item) => item.kind === "card" && (!item.dueAt || item.dueAt <= now))
    .sort((a, b) => (b.lapses ?? 0) - (a.lapses ?? 0) || (a.dueAt ?? 0) - (b.dueAt ?? 0));
  if (!due.length) return undefined;
  const topics = [...new Set(due.map((item) => clean(item.title)))].slice(0, 3);
  return {
    label: "Practice my due flashcards", mode: "quiz",
    prompt: `Quiz me on the ideas behind these due flashcards, using new wording:\n${topics.map((t) => `- ${t}`).join("\n")}`,
    reason: `Based on ${due.length} ${due.length === 1 ? "flashcard" : "flashcards"} due for review in Study desk.`,
  };
}
