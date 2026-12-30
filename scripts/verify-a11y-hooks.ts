import assert from "node:assert/strict";
import {
  nextMenuItemIndex,
  resolvePopoverFocusExit,
  shouldDismissDeferredFocusExit,
  shouldRestoreFocusToTrigger,
} from "../hooks/use-anchored-popover";
import { nextRovingRadioIndex } from "../hooks/use-roving-radio";
import { resolveNextTrapFocusIndex, wrapModalTabFocus } from "../hooks/use-modal-focus-trap";
import { isPointerOutsideDialog } from "../hooks/use-native-dialog";
import {
  EXAM_SHORTCUT_BLOCK_SELECTOR,
  formatExamShortcutHint,
  isExamShortcutBlockedTarget,
  parseShortcutPreference,
  resolveExamShortcut,
} from "../lib/finals/exam-shortcuts";
import { resolveExamNavigation } from "../lib/finals/exam-navigation";

// 1. Anchored popover menu item navigation (ArrowDown, ArrowUp, Home, End)
assert.equal(nextMenuItemIndex(-1, 6, "ArrowDown"), 0);
assert.equal(nextMenuItemIndex(-1, 6, "ArrowUp"), 5);
assert.equal(nextMenuItemIndex(0, 6, "ArrowDown"), 1);
assert.equal(nextMenuItemIndex(5, 6, "ArrowDown"), 0);
assert.equal(nextMenuItemIndex(0, 6, "ArrowUp"), 5);
assert.equal(nextMenuItemIndex(3, 6, "ArrowUp"), 2);
assert.equal(nextMenuItemIndex(3, 6, "Home"), 0);
assert.equal(nextMenuItemIndex(1, 6, "End"), 5);
assert.equal(nextMenuItemIndex(2, 6, "Tab"), null);
assert.equal(nextMenuItemIndex(0, 0, "ArrowDown"), null);

// 1b. Anchored popover focus-exit containment and focus-restoration rules
const panelItem = { id: "menu-item-1" };
const panelInput = { id: "study-page-input" };
const triggerChild = { id: "trigger-icon" };
const outsideControl = { id: "next-page-control" };
const mockBody = { id: "body" };
const mockDocumentElement = { id: "html" };
const mockPanel = {
  contains: (node: unknown) =>
    node === mockPanel || node === panelItem || node === panelInput,
};
const mockTrigger = {
  contains: (node: unknown) => node === mockTrigger || node === triggerChild,
};

assert.equal(
  resolvePopoverFocusExit(panelItem, mockPanel, mockTrigger),
  "keep",
  "focus moving to an item inside the panel stays open",
);
assert.equal(
  resolvePopoverFocusExit(mockPanel, mockPanel, mockTrigger),
  "keep",
  "focus moving to the panel itself stays open",
);
assert.equal(
  resolvePopoverFocusExit(mockTrigger, mockPanel, mockTrigger),
  "keep",
  "Shift+Tab back to the trigger keeps the popover open",
);
assert.equal(
  resolvePopoverFocusExit(triggerChild, mockPanel, mockTrigger),
  "keep",
  "focus moving inside the trigger keeps the popover open",
);
assert.equal(
  resolvePopoverFocusExit(outsideControl, mockPanel, mockTrigger),
  "dismiss",
  "Tab or Shift+Tab outside both panel and trigger dismisses the popover",
);
assert.equal(
  resolvePopoverFocusExit(null, mockPanel, mockTrigger),
  "defer",
  "null relatedTarget defers dismissal check to the next animation frame",
);
assert.equal(
  resolvePopoverFocusExit(undefined, mockPanel, mockTrigger),
  "defer",
  "undefined relatedTarget defers dismissal check to the next animation frame",
);

assert.equal(
  shouldDismissDeferredFocusExit(panelInput, mockPanel, mockTrigger, mockBody, mockDocumentElement),
  false,
  "clicking a label that focuses an input inside the panel keeps the popover open",
);
assert.equal(
  shouldDismissDeferredFocusExit(mockTrigger, mockPanel, mockTrigger, mockBody, mockDocumentElement),
  false,
  "deferred focus landing on the trigger keeps the popover open",
);
assert.equal(
  shouldDismissDeferredFocusExit(mockBody, mockPanel, mockTrigger, mockBody, mockDocumentElement),
  false,
  "clicking non-focusable padding inside the panel (activeElement === body) keeps the popover open",
);
assert.equal(
  shouldDismissDeferredFocusExit(mockDocumentElement, mockPanel, mockTrigger, mockBody, mockDocumentElement),
  false,
  "activeElement === documentElement does not prematurely dismiss",
);
assert.equal(
  shouldDismissDeferredFocusExit(null, mockPanel, mockTrigger, mockBody, mockDocumentElement),
  false,
  "null activeElement does not prematurely dismiss",
);
assert.equal(
  shouldDismissDeferredFocusExit(outsideControl, mockPanel, mockTrigger, mockBody, mockDocumentElement),
  true,
  "deferred focus landing on an outside control dismisses the popover",
);

assert.equal(
  shouldRestoreFocusToTrigger({
    hadFocusInside: true,
    suppressFocusReturn: false,
    focusDroppedOrInside: true,
  }),
  true,
  "Escape or explicit close restores focus to trigger when focus was inside",
);
assert.equal(
  shouldRestoreFocusToTrigger({
    hadFocusInside: true,
    suppressFocusReturn: true,
    focusDroppedOrInside: true,
  }),
  false,
  "focus-exit dismissal suppresses focus return to trigger",
);
assert.equal(
  shouldRestoreFocusToTrigger({
    hadFocusInside: true,
    suppressFocusReturn: false,
    focusDroppedOrInside: false,
  }),
  false,
  "closing when focus already moved to another control does not steal focus back",
);
assert.equal(
  shouldRestoreFocusToTrigger({
    hadFocusInside: false,
    suppressFocusReturn: false,
    focusDroppedOrInside: true,
  }),
  false,
  "closing when focus was never inside the panel does not steal focus",
);

// 2. Roving radio group navigation (ArrowDown, ArrowRight, ArrowUp, ArrowLeft, Home, End)
assert.equal(nextRovingRadioIndex(0, 4, "ArrowDown"), 1);
assert.equal(nextRovingRadioIndex(0, 4, "ArrowRight"), 1);
assert.equal(nextRovingRadioIndex(3, 4, "ArrowDown"), 0);
assert.equal(nextRovingRadioIndex(3, 4, "ArrowRight"), 0);
assert.equal(nextRovingRadioIndex(0, 4, "ArrowUp"), 3);
assert.equal(nextRovingRadioIndex(0, 4, "ArrowLeft"), 3);
assert.equal(nextRovingRadioIndex(2, 4, "ArrowUp"), 1);
assert.equal(nextRovingRadioIndex(2, 4, "ArrowLeft"), 1);
assert.equal(nextRovingRadioIndex(2, 4, "Home"), 0);
assert.equal(nextRovingRadioIndex(1, 4, "End"), 3);
assert.equal(nextRovingRadioIndex(0, 1, "ArrowDown"), 0);
assert.equal(nextRovingRadioIndex(0, 1, "ArrowLeft"), 0);
assert.equal(nextRovingRadioIndex(0, 4, "Enter"), null);
assert.equal(nextRovingRadioIndex(0, 0, "ArrowDown"), null);

// 3. Modal focus trap Tab / Shift+Tab wrap resolution
assert.equal(resolveNextTrapFocusIndex(0, 5, false), null);
assert.equal(resolveNextTrapFocusIndex(2, 5, false), null);
assert.equal(resolveNextTrapFocusIndex(4, 5, false), 0); // wrap forward last -> first
assert.equal(resolveNextTrapFocusIndex(-1, 5, false), 0); // escaped focus -> first
assert.equal(resolveNextTrapFocusIndex(4, 5, true), null);
assert.equal(resolveNextTrapFocusIndex(2, 5, true), null);
assert.equal(resolveNextTrapFocusIndex(0, 5, true), 4); // wrap backward first -> last
assert.equal(resolveNextTrapFocusIndex(-1, 5, true), 4); // escaped focus -> last
assert.equal(resolveNextTrapFocusIndex(0, 1, false), 0); // single item stays trapped
assert.equal(resolveNextTrapFocusIndex(0, 1, true), 0);
assert.equal(resolveNextTrapFocusIndex(0, 0, false), null);

// 4. Exam single-key shortcuts: form/interactive controls and the citation drawer
//    suppress shortcuts, and the character-shortcut preference has an explicit persisted opt-out.
for (const token of [
  "input",
  "textarea",
  "select",
  "button",
  "a[href]",
  "summary",
  "[contenteditable",
  "[role]",
  "dialog[open]",
  "[data-citation-drawer]",
]) {
  assert.ok(EXAM_SHORTCUT_BLOCK_SELECTOR.includes(token), `shortcut blocker includes ${token}`);
}
assert.equal(
  isExamShortcutBlockedTarget({ closest: (selector) => selector === EXAM_SHORTCUT_BLOCK_SELECTOR ? {} : null }),
  true,
  "form controls, links, buttons, summaries, contenteditable and role elements block shortcuts",
);
const matchesDrawerSelector = (selector: string) =>
  selector
    .split(",")
    .map((part) => part.trim())
    .includes("[data-citation-drawer]");
const drawerAsideTarget = {
  closest: (selector: string) => (matchesDrawerSelector(selector) ? { dataset: { citationDrawer: "true" } } : null),
};
const drawerStageTextNode = {
  parentElement: {
    closest: (selector: string) =>
      matchesDrawerSelector(selector) ? { dataset: { citationDrawer: "true" } } : null,
  },
};
assert.equal(
  isExamShortcutBlockedTarget(drawerAsideTarget),
  true,
  'elements inside [data-citation-drawer="true"] block exam shortcuts',
);
assert.equal(
  isExamShortcutBlockedTarget(drawerStageTextNode),
  true,
  'text nodes inside [data-citation-drawer="true"] block exam shortcuts via parentElement',
);
assert.equal(
  isExamShortcutBlockedTarget({ isContentEditable: true }),
  true,
  "contenteditable descendants block shortcuts",
);
assert.equal(
  isExamShortcutBlockedTarget({ parentElement: { closest: () => ({}) } }),
  true,
  "non-element keydown targets traverse to their parent element",
);
assert.equal(isExamShortcutBlockedTarget({ closest: () => null }), false);
assert.equal(isExamShortcutBlockedTarget(null), false);
assert.equal(parseShortcutPreference(null), true, "shortcuts are enabled by default");
assert.equal(parseShortcutPreference("on"), true);
assert.equal(parseShortcutPreference("off"), false, "explicit opt-out persists");

// 5. Exam shortcut resolution across active study/exam and post-submit review modes
const baseShortcutCtx = {
  key: "ArrowRight",
  repeat: false,
  submitted: false,
  mode: "study" as const,
  hasReview: false,
  hasFields: false,
  optionCount: 4,
  answerComplete: false,
  canCheck: false,
  canSelect: true,
  flagBusy: false,
  shortcutsEnabled: true,
  canGoPrev: true,
  canGoNext: true,
};

// Post-submit review allows ArrowLeft, ArrowRight, and F (unless flagBusy or shortcuts off), never A-E or Enter
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "ArrowLeft" }), { type: "prev" });
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "ArrowRight" }), { type: "next" });
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "f" }), { type: "flag-review" });
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "f", flagBusy: true }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "f", shortcutsEnabled: false }), null);
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "ArrowRight", shortcutsEnabled: false }), { type: "next" });
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "a" }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "c", canCheck: true }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, submitted: true, hasReview: true, key: "Enter", answerComplete: true, canCheck: true }), null);

// Active study mode: C always selects choice C (when selection allowed), Enter checks when complete and checkable
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "c", canCheck: false }), { type: "select", choice: "C" });
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "c", answerComplete: true, canCheck: true }), { type: "select", choice: "C" });
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "c", answerComplete: true, canCheck: false }), { type: "select", choice: "C" });
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "c", answerComplete: true, canCheck: false, canSelect: false }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "c", answerComplete: true, canCheck: true, shortcutsEnabled: false }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "c", answerComplete: true, canCheck: true, repeat: true }), null);
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "Enter", answerComplete: true, canCheck: true }), { type: "check" });
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "Enter", answerComplete: false, canCheck: true }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "Enter", answerComplete: true, canCheck: false }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "Enter", answerComplete: true, canCheck: true, shortcutsEnabled: false }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "Enter", answerComplete: true, canCheck: true, repeat: true }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "Enter", hasReview: true, answerComplete: true, canCheck: true }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "a", canCheck: false, canSelect: false }), null);
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "a", canCheck: true }), { type: "select", choice: "A" });
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, mode: "study", key: "f" }), { type: "flag-active" });

// Active exam mode: C selects choice C even when complete (if selection allowed); Enter does nothing; F flags
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, mode: "exam", key: "c", answerComplete: true, canCheck: true }), { type: "select", choice: "C" });
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "exam", key: "c", answerComplete: true, canCheck: false, canSelect: false }), null);
assert.equal(resolveExamShortcut({ ...baseShortcutCtx, mode: "exam", key: "Enter", answerComplete: true, canCheck: true }), null);
assert.deepEqual(resolveExamShortcut({ ...baseShortcutCtx, mode: "exam", key: "f" }), { type: "flag-active" });

// 5b. ArrowLeft/ArrowRight shortcut parity with resolveExamNavigation across active filtered subsets and auto-fallback
const singleFlagged = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 1,
  activeFilter: "flagged",
  shownIndices: [1],
});
assert.equal(
  resolveExamShortcut({ ...baseShortcutCtx, key: "ArrowLeft", canGoPrev: singleFlagged.canGoPrev, canGoNext: singleFlagged.canGoNext }),
  null,
  "single-item active filter disables ArrowLeft in parity with Previous button",
);
assert.equal(
  resolveExamShortcut({ ...baseShortcutCtx, key: "ArrowRight", canGoPrev: singleFlagged.canGoPrev, canGoNext: singleFlagged.canGoNext }),
  null,
  "single-item active filter disables ArrowRight in parity with footer Show all questions state",
);

const drainedFallback = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 1,
  activeFilter: "flagged",
  shownIndices: [],
});
assert.deepEqual(
  resolveExamShortcut({ ...baseShortcutCtx, key: "ArrowLeft", canGoPrev: drainedFallback.canGoPrev, canGoNext: drainedFallback.canGoNext }),
  { type: "prev" },
  "auto-fallback after draining active filter restores ArrowLeft",
);
assert.deepEqual(
  resolveExamShortcut({ ...baseShortcutCtx, key: "ArrowRight", canGoPrev: drainedFallback.canGoPrev, canGoNext: drainedFallback.canGoNext }),
  { type: "next" },
  "auto-fallback after draining active filter restores ArrowRight",
);

const multiSubsetMiddle = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 4,
  activeFilter: "unanswered",
  shownIndices: [1, 4, 8],
});
assert.deepEqual(
  resolveExamShortcut({ ...baseShortcutCtx, key: "ArrowLeft", canGoPrev: multiSubsetMiddle.canGoPrev, canGoNext: multiSubsetMiddle.canGoNext }),
  { type: "prev" },
);
assert.deepEqual(
  resolveExamShortcut({ ...baseShortcutCtx, key: "ArrowRight", canGoPrev: multiSubsetMiddle.canGoPrev, canGoNext: multiSubsetMiddle.canGoNext }),
  { type: "next" },
);

// Hint bar formatting
assert.equal(
  formatExamShortcutHint({ shortcutsEnabled: true, submitted: true, mode: "exam", hasReview: true, hasFields: false }),
  "Keys: arrows navigate, F flag",
);
assert.equal(
  formatExamShortcutHint({ shortcutsEnabled: true, submitted: false, mode: "study", hasReview: false, hasFields: false }),
  "Keys: A–E select, Enter check, arrows navigate, F flag",
);
assert.equal(
  formatExamShortcutHint({ shortcutsEnabled: true, submitted: false, mode: "study", hasReview: false, hasFields: true }),
  "Keys: arrows navigate, Enter check, F flag",
);
assert.equal(
  formatExamShortcutHint({ shortcutsEnabled: true, submitted: false, mode: "exam", hasReview: false, hasFields: false }),
  "Keys: A–E select, arrows navigate, F flag",
);
assert.equal(
  formatExamShortcutHint({ shortcutsEnabled: false, submitted: true, mode: "exam", hasReview: true, hasFields: false }),
  "Single-key shortcuts off",
);

// 6. Native dialog backdrop hit-testing and Tab focus-trap helper export
const mockDialog = {
  getBoundingClientRect: () => ({ left: 100, right: 500, top: 80, bottom: 320 }),
};
assert.equal(isPointerOutsideDialog({ clientX: 250, clientY: 200 }, mockDialog), false);
assert.equal(isPointerOutsideDialog({ clientX: 100, clientY: 80 }, mockDialog), false);
assert.equal(isPointerOutsideDialog({ clientX: 500, clientY: 320 }, mockDialog), false);
assert.equal(isPointerOutsideDialog({ clientX: 99, clientY: 200 }, mockDialog), true);
assert.equal(isPointerOutsideDialog({ clientX: 501, clientY: 200 }, mockDialog), true);
assert.equal(isPointerOutsideDialog({ clientX: 250, clientY: 79 }, mockDialog), true);
assert.equal(isPointerOutsideDialog({ clientX: 250, clientY: 321 }, mockDialog), true);
assert.equal(
  wrapModalTabFocus(
    { key: "Enter", shiftKey: false, defaultPrevented: false, preventDefault: () => {} },
    null,
  ),
  false,
);
assert.equal(
  wrapModalTabFocus(
    { key: "Tab", shiftKey: false, defaultPrevented: true, preventDefault: () => {} },
    null,
  ),
  false,
);

console.log("All accessibility hook unit assertions passed.");
