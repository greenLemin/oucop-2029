"use client";

import {
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
} from "react";

export type PointerCoordinates = {
  clientX: number;
  clientY: number;
};

export type DialogBoundsTarget = {
  getBoundingClientRect: () => Pick<DOMRect, "left" | "right" | "top" | "bottom">;
};

export function isPointerOutsideDialog(
  event: PointerCoordinates,
  dialog: DialogBoundsTarget,
): boolean {
  const rect = dialog.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

export function useNativeDialog({
  open,
  locked = false,
  onClose,
  preventCancel = false,
}: {
  open: boolean;
  locked?: boolean;
  onClose: () => void;
  preventCancel?: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pointerDownOutside = useRef(false);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      el.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    if (locked) {
      event.preventDefault();
      return;
    }
    if (preventCancel) {
      event.preventDefault();
      onClose();
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDialogElement>) => {
    const el = dialogRef.current;
    pointerDownOutside.current = Boolean(
      el && el.open && isPointerOutsideDialog(event, el),
    );
  };

  const handleClick = (event: ReactMouseEvent<HTMLDialogElement>) => {
    const el = dialogRef.current;
    if (
      !locked &&
      el &&
      el.open &&
      pointerDownOutside.current &&
      isPointerOutsideDialog(event, el)
    ) {
      onClose();
    }
    pointerDownOutside.current = false;
  };

  return {
    dialogRef,
    dialogHandlers: {
      onClose,
      onCancel: handleCancel,
      onPointerDown: handlePointerDown,
      onClick: handleClick,
    },
  };
}
