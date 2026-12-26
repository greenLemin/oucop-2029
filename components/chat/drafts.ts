import { initialPreferences, type Preferences } from "@/lib/chat/study";
import type { Message } from "./types";

export type ThreadDraft = {
  text: string;
  files: File[];
  preferences: Preferences;
  studyContext?: Message["studyContext"];
  editing: string | null;
  skillIds: string[];
  sourceIds: string[];
  evidenceOnly: boolean;
  selectedAttachments: string[];
};

export type StoredDraft = Omit<ThreadDraft, "files" | "editing">;

export function draftKey(id?: string | null) {
  return id || "new";
}

export function isDefaultPreferences(p: Preferences) {
  return (
    p.mode === "ask" &&
    p.depth === "standard" &&
    p.count === 5 &&
    p.difficulty === "exam"
  );
}

export function hasDraftContent(d: ThreadDraft) {
  return Boolean(
    d.text.trim() ||
      d.files.length > 0 ||
      !isDefaultPreferences(d.preferences) ||
      d.studyContext ||
      d.editing ||
      d.skillIds.length > 0 ||
      d.sourceIds.length > 0 ||
      d.evidenceOnly ||
      d.selectedAttachments.length > 0,
  );
}

export function toStoredDraft(draft: ThreadDraft): StoredDraft {
  return {
    text: draft.text,
    preferences: draft.preferences,
    studyContext: draft.studyContext,
    skillIds: draft.skillIds,
    sourceIds: draft.sourceIds,
    evidenceOnly: draft.evidenceOnly,
    selectedAttachments: draft.selectedAttachments,
  };
}

export function serializeThreadDrafts(
  drafts: Iterable<[string, ThreadDraft]>,
): string | null {
  const serializable: Record<string, StoredDraft> = {};
  for (const [key, draft] of drafts) {
    const stored = toStoredDraft(draft);
    if (hasDraftContent({ ...stored, files: [], editing: null })) {
      serializable[key] = stored;
    }
  }
  return Object.keys(serializable).length > 0
    ? JSON.stringify(serializable)
    : null;
}

export function persistThreadDrafts(
  storage: Pick<Storage, "setItem" | "removeItem">,
  storageKey: string,
  drafts: Iterable<[string, ThreadDraft]>,
): void {
  try {
    const payload = serializeThreadDrafts(drafts);
    if (payload) {
      storage.setItem(storageKey, payload);
    } else {
      storage.removeItem(storageKey);
    }
  } catch {
    /* ignore storage errors */
  }
}

export function restoreThreadDrafts(
  raw: string | null | undefined,
): Map<string, ThreadDraft> {
  const next = new Map<string, ThreadDraft>();
  if (!raw) return next;
  try {
    const parsed = JSON.parse(raw) as Record<string, StoredDraft>;
    if (!parsed || typeof parsed !== "object") return next;
    for (const [key, draft] of Object.entries(parsed)) {
      if (draft && typeof draft.text === "string") {
        next.set(key, {
          text: draft.text,
          files: [],
          preferences: draft.preferences ?? initialPreferences(),
          studyContext: draft.studyContext,
          editing: null,
          skillIds: Array.isArray(draft.skillIds) ? draft.skillIds : [],
          sourceIds: Array.isArray(draft.sourceIds) ? draft.sourceIds : [],
          evidenceOnly: Boolean(draft.evidenceOnly),
          selectedAttachments: Array.isArray(draft.selectedAttachments)
            ? draft.selectedAttachments
            : [],
        });
      }
    }
  } catch {
    /* ignore malformed storage */
  }
  return next;
}
