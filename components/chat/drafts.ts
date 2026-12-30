import { initialPreferences, type Preferences } from "@/lib/chat/study";
import type { Message } from "./types";

export type EditDraftStash = {
  text: string;
  studyContext?: Message["studyContext"];
};

export type ThreadDraft = {
  text: string;
  files: File[];
  preferences: Preferences;
  studyContext?: Message["studyContext"];
  editing: string | null;
  editStash?: EditDraftStash;
  skillIds: string[];
  threadSkillIds?: string[];
  sourceIds: string[];
  evidenceOnly: boolean;
  selectedAttachments: string[];
};

export type StoredDraft = Omit<ThreadDraft, "files" | "editing" | "editStash">;

export function beginEditDraft(
  current: {
    editing: string | null;
    editStash?: EditDraftStash;
    text: string;
    studyContext?: Message["studyContext"];
  },
  message: Pick<Message, "id" | "text" | "studyContext">,
): {
  editing: string;
  editStash: EditDraftStash;
  text: string;
  studyContext?: Message["studyContext"];
} {
  const editStash: EditDraftStash =
    current.editing !== null
      ? (current.editStash ?? { text: "", studyContext: undefined })
      : {
          text: current.text,
          studyContext: current.studyContext,
        };
  return {
    editing: message.id,
    editStash,
    text: message.text,
    studyContext: message.studyContext,
  };
}

export function cancelEditDraft(editStash?: EditDraftStash): {
  editing: null;
  editStash: undefined;
  text: string;
  studyContext?: Message["studyContext"];
} {
  return {
    editing: null,
    editStash: undefined,
    text: editStash?.text ?? "",
    studyContext: editStash?.studyContext,
  };
}

export function applySuggestedPromptDraft(
  current: {
    editing: string | null;
    editStash?: EditDraftStash;
    studyContext?: Message["studyContext"];
  },
  prompt: string,
): {
  editing: null;
  editStash: undefined;
  text: string;
  studyContext?: Message["studyContext"];
} {
  return {
    editing: null,
    editStash: undefined,
    text: prompt,
    studyContext:
      current.editing !== null
        ? current.editStash?.studyContext
        : current.studyContext,
  };
}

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
      d.editStash?.text.trim() ||
      d.editStash?.studyContext ||
      d.skillIds.length > 0 ||
      (d.threadSkillIds?.length ?? 0) > 0 ||
      d.sourceIds.length > 0 ||
      d.evidenceOnly ||
      d.selectedAttachments.length > 0,
  );
}

export function toStoredDraft(draft: ThreadDraft): StoredDraft {
  const text = draft.editing ? (draft.editStash?.text ?? "") : draft.text;
  const studyContext = draft.editing
    ? draft.editStash?.studyContext
    : draft.studyContext;
  return {
    text,
    preferences: draft.preferences,
    studyContext,
    skillIds: draft.skillIds,
    ...(draft.threadSkillIds?.length
      ? { threadSkillIds: draft.threadSkillIds }
      : {}),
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

export const DRAFT_PERSIST_DEBOUNCE_MS = 300;

export type DebouncedDraftPersister = {
  schedule: () => void;
  flush: () => void;
  flushNow: () => void;
  cancel: () => void;
  hasPending: () => boolean;
};

export function createDebouncedDraftPersister({
  persist,
  delayMs = DRAFT_PERSIST_DEBOUNCE_MS,
  setTimer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = (id) => clearTimeout(id),
}: {
  persist: () => void;
  delayMs?: number;
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}): DebouncedDraftPersister {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending = false;

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  return {
    schedule() {
      pending = true;
      clearPendingTimer();
      timer = setTimer(() => {
        timer = null;
        pending = false;
        persist();
      }, delayMs);
    },
    flush() {
      clearPendingTimer();
      if (!pending) return;
      pending = false;
      persist();
    },
    flushNow() {
      clearPendingTimer();
      pending = false;
      persist();
    },
    cancel() {
      clearPendingTimer();
      pending = false;
    },
    hasPending() {
      return pending;
    },
  };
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
        const restoredThreadSkillIds = Array.isArray(draft.threadSkillIds)
          ? draft.threadSkillIds.filter(
              (item): item is string => typeof item === "string",
            )
          : [];
        next.set(key, {
          text: draft.text,
          files: [],
          preferences: draft.preferences ?? initialPreferences(),
          studyContext: draft.studyContext,
          editing: null,
          skillIds: Array.isArray(draft.skillIds) ? draft.skillIds : [],
          ...(restoredThreadSkillIds.length
            ? { threadSkillIds: restoredThreadSkillIds }
            : {}),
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
