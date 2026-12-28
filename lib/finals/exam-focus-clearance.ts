/**
 * Focus clearance helpers for mobile Exam Focus (WCAG 2.2 SC 2.4.11).
 *
 * Ensures keyboard-focused controls outside sticky chrome are scrolled clear
 * of `.site-header`, `.exam-status-bar`, and sticky `.question-controls`,
 * leaving room for the 2px focus ring and 2px offset (`--focus-ring-width`
 * + `--focus-ring-offset`).
 */

export const FOCUS_RING_CLEARANCE_PX = 8;

export const STICKY_CHROME_SKIP_SELECTOR =
  ".site-header, .exam-status-bar, .question-controls, dialog[open], [data-exam-calculator]";

export interface VerticalRect {
  top: number;
  bottom: number;
  width?: number;
  height?: number;
}

export interface FocusClearanceInput {
  targetRect: VerticalRect;
  viewportHeight: number;
  topObstructionBottom: number;
  bottomObstructionTop: number;
  bufferPx?: number;
}

/**
 * Computes the minimal vertical `window.scrollBy` delta needed to uncover
 * `targetRect` (plus focus-ring clearance) from top and bottom sticky bands.
 *
 * Returns `0` when the target is zero-sized or already unobstructed.
 */
export function computeFocusClearanceDelta({
  targetRect,
  viewportHeight,
  topObstructionBottom,
  bottomObstructionTop,
  bufferPx = FOCUS_RING_CLEARANCE_PX,
}: FocusClearanceInput): number {
  const height = targetRect.height ?? targetRect.bottom - targetRect.top;
  if (height <= 0 || viewportHeight <= 0) return 0;
  if (targetRect.width !== undefined && targetRect.width <= 0) return 0;

  const safeTop = Math.max(0, topObstructionBottom) + bufferPx;
  const safeBottom = Math.min(viewportHeight, bottomObstructionTop) - bufferPx;

  if (targetRect.top < safeTop) {
    return Math.floor(targetRect.top - safeTop);
  }

  if (targetRect.bottom > safeBottom) {
    const needed = targetRect.bottom - safeBottom;
    const maxScrollBeforeTopClip = Math.max(0, targetRect.top - safeTop);
    const clamped = Math.min(needed, maxScrollBeforeTopClip);
    return clamped > 0 ? Math.ceil(clamped) : 0;
  }

  return 0;
}

/**
 * Resolves the visual bounding element to clear when `target` receives focus.
 *
 * Answer tiles apply `.answer:has(:focus-visible)` outlines around the entire
 * card (for both the visually hidden 1x1 radio input and `.answer-strike-btn`),
 * so clearing the enclosing `.answer` tile keeps both the control and the full
 * option card + focus ring unobstructed.
 */
export function resolveFocusClearanceElement(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  if (target.closest(STICKY_CHROME_SKIP_SELECTOR)) return null;
  return target.closest(".answer") ?? target;
}
