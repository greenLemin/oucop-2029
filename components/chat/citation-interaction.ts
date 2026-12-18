export function shouldCaptureCitationEscape({
  key,
  focusInside,
  pinned,
}: {
  key: string;
  focusInside: boolean;
  pinned: boolean;
}) {
  return key === "Escape" && (focusInside || pinned);
}

export function shouldKeepCitationPopoverOpenOnBlur({
  relatedTargetInside,
  pointerInside,
}: {
  relatedTargetInside: boolean;
  pointerInside: boolean;
}) {
  return relatedTargetInside || pointerInside;
}

export function shouldOpenCitationPopoverOnFocus({
  pointerDown,
  restoringFocus,
}: {
  pointerDown: boolean;
  restoringFocus: boolean;
}) {
  return !pointerDown && !restoringFocus;
}
