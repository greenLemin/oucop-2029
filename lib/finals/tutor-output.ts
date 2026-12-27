import { z } from "zod";
import { normalizeCitationMarkers } from "../chat/citations";
import { OuError, parseOuJson } from "./ou-provider";
import { tokens, type Evidence } from "./evidence";
import { normalizedQuote, quoteMatchesSource } from "./source-quote";
import type { TutorCitation, TutorItem, TutorMessage, TutorMode } from "./types";

export type TutorReply = Pick<TutorMessage, "title" | "text" | "sources" | "citations" | "blocks" | "basis" | "unanswered" | "items" | "status" | "graded" | "retryable" | "retryAt">;

export const citationInput = z.array(z.object({
  id: z.string().trim().regex(/^S\d+$/i),
  quote: z.string().trim().min(15).max(240),
})).min(1).max(6);
const block = z.object({ text: z.string().trim().min(1).max(2200), citations: citationInput });
const item = z.object({
  prompt: z.string().trim().min(1).max(1200),
  reveal: z.string().trim().min(1).max(1800),
  citations: citationInput,
});
const response = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unsupported") }),
  z.object({ status: z.literal("clarify"), question: z.string().trim().min(3).max(240).regex(/^[^?\r\n]+\?$/) }),
  z.object({
    status: z.literal("grounded"),
    title: z.string().trim().max(90).nullish(),
    blocks: z.array(block).min(1).max(6),
    unanswered: z.string().trim().min(1).max(300).nullish(),
    items: z.array(item).min(2).max(5).optional(),
  }),
]);

const titles: Record<TutorMode, string> = {
  ask: "Course explanation", hint: "A hint", summary: "Study recap", explain: "More on this question",
  case: "Practice case", quiz: "Practice quiz", plan: "Your study plan", flashcards: "Flashcards",
};

export function noTutorEvidence(): TutorReply {
  return {
    status: "unsupported", title: "No matching course material",
    text: "I couldn’t find enough in the selected sources. Try naming a course topic or widening your selection.",
  };
}

function stripDroppedMarkers(text: string, allowedIds: Set<string>): string {
  let dropped = false;
  const cleaned = normalizeCitationMarkers(text).replace(/\[(S\d+)\]/gi, (match, id: string) => {
    if (allowedIds.has(id.toUpperCase())) return match;
    dropped = true;
    return "";
  });
  return (
    dropped
      ? cleaned
          .replace(/[ \t]{2,}/g, " ")
          .replace(/[ \t]+([,.;:!?)\]])/g, "$1")
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n[ \t]+/g, "\n")
      : cleaned
  ).trim();
}

export function validateTutorCitations(
  entries: z.infer<typeof citationInput>, text: string, evidenceById: Map<string, Evidence>,
) {
  const supported = new Map<string, TutorCitation & { quote: string }>();
  for (const entry of entries) {
    const id = entry.id.toUpperCase();
    const result = evidenceById.get(id);
    if (!result) throw new OuError("invalid_output", undefined, undefined, "unknown_citation");
    const quote = normalizedQuote(entry.quote);
    if (quote.length < 15 || !quoteMatchesSource(result.text, entry.quote))
      throw new OuError("invalid_output", undefined, undefined, "quote_mismatch");
    if (!supported.has(id)) supported.set(id, { ...result, quote });
  }
  for (const [, id] of normalizeCitationMarkers(text).matchAll(/\[(S\d+)\]/gi)) {
    if (!supported.has(id.toUpperCase())) throw new OuError("invalid_output", undefined, undefined, "uncited_reference");
  }
  return [...supported.values()];
}

export function parseTutorReply(raw: string, evidence: Evidence[], mode: TutorMode, exactLookup = false): TutorReply {
  const decoded = response.safeParse(parseOuJson(raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim()));
  if (!decoded.success) throw new OuError("invalid_output", undefined, undefined, "reply_shape");
  const value = decoded.data;
  if (value.status === "unsupported") {
    const citations = evidence.slice(0, 2);
    return mode === "ask" && citations.length ? {
      status: "unsupported", title: "Related course excerpts",
      text: "The tutor couldn’t verify a direct answer. Check the related course pages below.",
      citations, sources: citations.map(({ source }) => source),
    } : noTutorEvidence();
  }
  if (value.status === "clarify") return { status: "clarify", title: "One detail to clarify", text: value.question };
  if (mode === "quiz") throw new OuError("invalid_output", undefined, undefined, "quiz_from_model");
  const itemCount = value.items?.length ?? 0;
  if (mode === "case" ? itemCount < 2 || itemCount > 3 : mode === "flashcards" ? itemCount < 3 : itemCount > 0)
    throw new OuError("invalid_output", undefined, undefined, "activity_shape");

  const byId = new Map(evidence.map((entry) => [entry.id, entry]));
  function citations(entries: z.infer<typeof citationInput>, text: string) {
    const entriesWithQuotes = validateTutorCitations(entries, text, byId);
    if (entriesWithQuotes.length < 2) return entriesWithQuotes;
    // Keep valid paraphrases. Remove an extra quote only when it has no overlap
    // and another checked quote already shares terms with the point.
    const terms = new Set(tokens(text));
    const aligned = entriesWithQuotes.filter(({ quote }) => tokens(quote ?? "").some((term) => terms.has(term)));
    return aligned.length ? aligned : entriesWithQuotes;
  }

  const blocks = value.blocks.map(({ text, citations: ids }) => {
    const claim = normalizeCitationMarkers(text).replace(/\s*\[S\d+\]/gi, "").trim();
    if (!claim) throw new OuError("invalid_output", undefined, undefined, "empty_claim");
    if (exactLookup && ids.length !== 1) throw new OuError("invalid_output", undefined, undefined, "exact_lookup_shape");
    const sources = citations(ids, text);
    return { text: exactLookup ? sources[0].quote : claim, citations: sources };
  });
  const items: TutorItem[] | undefined = value.items?.map(({ prompt, reveal, citations: ids }) => {
    const entries = citations(ids, prompt + "\n" + reveal);
    const allowedIds = new Set(entries.map(({ id }) => id.toUpperCase()));
    const cleanPrompt = stripDroppedMarkers(prompt, allowedIds);
    const cleanReveal = stripDroppedMarkers(reveal, allowedIds);
    if (!cleanPrompt || !cleanReveal) throw new OuError("invalid_output", undefined, undefined, "empty_claim");
    return { prompt: cleanPrompt, reveal: cleanReveal, citations: entries, sources: entries.map(({ source }) => source) };
  });
  const support = [
    ...new Map(
      [
        ...blocks.flatMap(({ citations: entries }) => entries),
        ...(items ?? []).flatMap(({ citations: entries }) => entries ?? []),
      ].map((entry) => [entry.id + "\n" + entry.quote, entry]),
    ).values(),
  ];
  const unanswered = mode === "ask" ? value.unanswered ?? undefined : undefined;
  const text = blocks.map(({ text, citations: entries }) =>
    text + " " + entries.map(({ id }) => "[" + id + "]").join(" "));
  if (unanswered) text.push("Evidence gap: " + unanswered);
  return {
    title: exactLookup ? "From your course materials" : value.title || titles[mode], status: "grounded",
    text: text.join("\n\n"), unanswered,
    blocks: blocks.map(({ text, citations }) => ({ text, citations: citations.map(({ id, quote }) => ({ id, quote })) })),
    citations: support, sources: [...new Map(support.map(({ id, source }) => [id, source])).values()], items,
  };
}
