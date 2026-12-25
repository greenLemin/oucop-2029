import assert from "node:assert/strict";
import { nextMenuItemIndex } from "../hooks/use-anchored-popover";
import { nextRovingRadioIndex } from "../hooks/use-roving-radio";
import { resolveNextTrapFocusIndex, wrapModalTabFocus } from "../hooks/use-modal-focus-trap";
import { isPointerOutsideDialog } from "../hooks/use-native-dialog";
import {
  EXAM_SHORTCUT_BLOCK_SELECTOR,
  isExamShortcutBlockedTarget,
  parseShortcutPreference,
} from "../lib/finals/exam-shortcuts";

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

// 4. Exam single-key shortcuts: form/interactive controls suppress shortcuts and
//    the character-shortcut preference has an explicit persisted opt-out.
for (const token of ["input", "textarea", "select", "button", "a[href]", "summary", "[contenteditable", "[role]", "dialog[open]"]) {
  assert.ok(EXAM_SHORTCUT_BLOCK_SELECTOR.includes(token), `shortcut blocker includes ${token}`);
}
assert.equal(
  isExamShortcutBlockedTarget({ closest: (selector) => selector === EXAM_SHORTCUT_BLOCK_SELECTOR ? {} : null }),
  true,
  "form controls, links, buttons, summaries, contenteditable and role elements block shortcuts",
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

// 5. Native dialog backdrop hit-testing and Tab focus-trap helper export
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
