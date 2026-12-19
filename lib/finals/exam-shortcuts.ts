// Single-key exam shortcuts (A-E select, F flag) are opt-out per WCAG 2.1.4.
// They are ignored whenever focus is inside a form control or interactive
// element so native keyboard behaviour (for example radio-group arrow keys)
// is preserved.
export const EXAM_SHORTCUTS_STORAGE_KEY = "p2-finals-exam-shortcuts";
export const EXAM_SHORTCUTS_CHANGE_EVENT = "p2-finals-exam-shortcuts-change";

export const EXAM_SHORTCUT_BLOCK_SELECTOR = [
  "dialog[open]",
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

export function isExamShortcutBlockedTarget(
  target: EventTarget | ShortcutTargetLike | null,
): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as ShortcutTargetLike;
  if (candidate.isContentEditable) return true;
  if (
    typeof candidate.closest === "function" &&
    candidate.closest(EXAM_SHORTCUT_BLOCK_SELECTOR)
  ) {
    return true;
  }
  const parent = candidate.parentElement;
  if (
    parent &&
    typeof parent.closest === "function" &&
    parent.closest(EXAM_SHORTCUT_BLOCK_SELECTOR)
  ) {
    return true;
  }
  return false;
}

export function parseShortcutPreference(
  value: string | null | undefined,
): boolean {
  return value !== "off";
}
