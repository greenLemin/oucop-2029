import assert from "node:assert/strict";
import { nextMenuItemIndex } from "../hooks/use-anchored-popover";
import { nextRovingRadioIndex } from "../hooks/use-roving-radio";
import { resolveNextTrapFocusIndex } from "../hooks/use-modal-focus-trap";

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

console.log("All accessibility hook unit assertions passed.");
