import { choices, type Choice } from "./types";

// Single-key exam shortcuts (A-E select, C check, F flag) are opt-out per WCAG 2.1.4.
// They are ignored whenever focus is inside a form control or interactive
// element so native keyboard behaviour (for example radio-group arrow keys)
// is preserved.
export const EXAM_SHORTCUTS_STORAGE_KEY = "p2-finals-exam-shortcuts";
export const EXAM_SHORTCUTS_CHANGE_EVENT = "p2-finals-exam-shortcuts-change";

export const EXAM_SHORTCUT_BLOCK_SELECTOR = [
  "dialog[open]",
  "[data-citation-drawer]",
  "[data-exam-calculator]",
  "[data-lab-drawer]",
  "[data-highlight-popover]",
  "input",
  "textarea",
  "select",
  "button",
  "a[href]",
  "summary",
  "[contenteditable]:not([contenteditable='false'])",
  "[role]",
].join(", ");

type ShortcutTargetLike = {
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
  parentElement?: ShortcutTargetLike | null;
};

export function isExamShortcutBlockedTarget(target: EventTarget | ShortcutTargetLike | null): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as ShortcutTargetLike;
  if (candidate.isContentEditable) return true;
  if (typeof candidate.closest === "function" && candidate.closest(EXAM_SHORTCUT_BLOCK_SELECTOR)) {
    return true;
  }
  const parent = candidate.parentElement;
  if (parent && typeof parent.closest === "function" && parent.closest(EXAM_SHORTCUT_BLOCK_SELECTOR)) {
    return true;
  }
  return false;
}

export function parseShortcutPreference(value: string | null | undefined): boolean {
  return value !== "off";
}

let shortcutPreferenceFallback: boolean | null = null;

export function getDefaultShortcutPreference(): boolean {
  return true;
}

export function readShortcutPreference(): boolean {
  if (shortcutPreferenceFallback !== null) return shortcutPreferenceFallback;
  if (typeof window === "undefined") return getDefaultShortcutPreference();
  try {
    return parseShortcutPreference(window.localStorage.getItem(EXAM_SHORTCUTS_STORAGE_KEY));
  } catch {
    return getDefaultShortcutPreference();
  }
}

export function writeShortcutPreference(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (enabled) window.localStorage.removeItem(EXAM_SHORTCUTS_STORAGE_KEY);
    else window.localStorage.setItem(EXAM_SHORTCUTS_STORAGE_KEY, "off");
    shortcutPreferenceFallback = null;
  } catch {
    shortcutPreferenceFallback = enabled;
  }
  window.dispatchEvent(new Event(EXAM_SHORTCUTS_CHANGE_EVENT));
}

export function subscribeShortcutPreference(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === EXAM_SHORTCUTS_STORAGE_KEY) onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EXAM_SHORTCUTS_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(EXAM_SHORTCUTS_CHANGE_EVENT, onChange);
  };
}

export type ExamShortcutAction =
  | { type: "prev" }
  | { type: "next" }
  | { type: "flag-active" }
  | { type: "flag-review" }
  | { type: "check" }
  | { type: "select"; choice: Choice }
  | null;

export type ExamShortcutContext = {
  key: string;
  repeat: boolean;
  submitted: boolean;
  mode: "study" | "exam";
  hasReview: boolean;
  hasFields: boolean;
  optionCount: number;
  answerComplete: boolean;
  canCheck: boolean;
  canSelect: boolean;
  flagBusy: boolean;
  shortcutsEnabled: boolean;
  canGoPrev: boolean;
  canGoNext: boolean;
};

export function resolveExamShortcut(ctx: ExamShortcutContext): ExamShortcutAction {
  if (ctx.key === "ArrowLeft") {
    return ctx.canGoPrev ? { type: "prev" } : null;
  }
  if (ctx.key === "ArrowRight") {
    return ctx.canGoNext ? { type: "next" } : null;
  }
  if (!ctx.shortcutsEnabled || ctx.repeat) return null;

  const upper = ctx.key.toUpperCase();
  if (upper === "F") {
    if (ctx.submitted) {
      return ctx.flagBusy ? null : { type: "flag-review" };
    }
    return { type: "flag-active" };
  }

  if (ctx.submitted) return null;

  if (upper === "C" && ctx.mode === "study" && !ctx.hasReview) {
    // Once a study-mode MCQ answer is complete, C means check only; never fall
    // through to selecting choice C while a check is unavailable or in flight.
    if (ctx.answerComplete) {
      return ctx.canCheck ? { type: "check" } : null;
    }
  }

  if (!ctx.hasFields && !ctx.hasReview && ctx.canSelect) {
    const choiceIdx = choices.indexOf(upper as Choice);
    if (choiceIdx >= 0 && choiceIdx < ctx.optionCount) {
      return { type: "select", choice: choices[choiceIdx] };
    }
  }

  return null;
}

export function formatExamShortcutHint(opts: {
  shortcutsEnabled: boolean;
  submitted: boolean;
  mode: "study" | "exam";
  hasReview: boolean;
  hasFields: boolean;
}): string {
  if (!opts.shortcutsEnabled) return "Single-key shortcuts off";
  if (opts.submitted || opts.hasReview) return "Keys: arrows navigate, F flag";
  if (opts.mode === "study") {
    return opts.hasFields
      ? "Keys: arrows navigate, C check, F flag"
      : "Keys: A–E select, C check, arrows navigate, F flag";
  }
  return opts.hasFields
    ? "Keys: arrows navigate, F flag"
    : "Keys: A–E select, arrows navigate, F flag";
}
