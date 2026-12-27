import {
  mistakeNoteId,
  sanitizeObjectiveIds,
  sanitizeStudyHref,
  sanitizeStudySources,
} from "./mistake-notes";
import type { StudyItem } from "./study-items";

export const MAX_STUDY_ID_LENGTH = 260;
export const MAX_STUDY_TITLE_LENGTH = 4000;
export const MAX_STUDY_BODY_LENGTH = 65000;

export function formatClippedExcerpt(rawText: string): string {
  return rawText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

export function quoteClippedExcerpt(rawText: string): string {
  const normalized = formatClippedExcerpt(rawText);
  if (!normalized) return "";
  return `"${normalized}"`;
}

export function buildClippedMistakeNoteItem(input: {
  questionId: string;
  stem: string;
  excerpt: string;
  existing?: StudyItem;
  href?: string;
  sources?: { label: string; href: string }[];
  objectiveIds?: string[];
  now?: number;
}): StudyItem | null {
  const quoted = quoteClippedExcerpt(input.excerpt);
  if (!quoted) return null;

  const existingBody = input.existing?.body?.trim() ?? "";
  const combinedBody = existingBody ? `${existingBody}\n\n${quoted}` : quoted;
  const boundedBody = combinedBody.slice(0, MAX_STUDY_BODY_LENGTH);
  const titleSource = input.stem.trim() || input.existing?.title?.trim() || `Question ${input.questionId}`;
  const boundedTitle = titleSource.slice(0, MAX_STUDY_TITLE_LENGTH);
  const updatedAt = input.now ?? Date.now();

  const resolvedSources =
    sanitizeStudySources(input.sources?.length ? input.sources : input.existing?.sources);
  const resolvedHref = sanitizeStudyHref(input.href) ?? sanitizeStudyHref(input.existing?.href);
  const resolvedObjectiveIds =
    sanitizeObjectiveIds(input.objectiveIds) ?? sanitizeObjectiveIds(input.existing?.objectiveIds);

  return {
    ...input.existing,
    id: mistakeNoteId(input.questionId).slice(0, MAX_STUDY_ID_LENGTH),
    kind: "note",
    title: boundedTitle,
    body: boundedBody,
    category: input.existing?.category,
    href: resolvedHref,
    sources: resolvedSources,
    objectiveIds: resolvedObjectiveIds,
    updatedAt,
    deleted: false,
  };
}

export function buildClippedFlashcardItem(input: {
  questionId: string;
  stem: string;
  excerpt: string;
  href?: string;
  sources?: { label: string; href: string }[];
  objectiveIds?: string[];
  now?: number;
}): StudyItem | null {
  const normalizedExcerpt = formatClippedExcerpt(input.excerpt);
  if (!normalizedExcerpt) return null;

  const now = input.now ?? Date.now();
  const suffix = `:${now}`;
  const maxQuestionPart = Math.max(1, MAX_STUDY_ID_LENGTH - "clip:".length - suffix.length);
  const id = `clip:${input.questionId.slice(0, maxQuestionPart)}${suffix}`;

  const title = (input.stem.trim() || `Question ${input.questionId}`).slice(0, MAX_STUDY_TITLE_LENGTH);
  const body = normalizedExcerpt.slice(0, MAX_STUDY_BODY_LENGTH);

  return {
    id,
    kind: "card",
    title,
    body,
    href: sanitizeStudyHref(input.href),
    sources: sanitizeStudySources(input.sources),
    objectiveIds: sanitizeObjectiveIds(input.objectiveIds),
    dueAt: now,
    streak: 0,
    suspended: false,
    updatedAt: now,
  };
}
