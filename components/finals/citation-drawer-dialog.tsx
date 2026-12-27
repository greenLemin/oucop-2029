"use client";

import { useEffect, type ReactNode, type RefObject } from "react";
import { wrapModalTabFocus } from "@/hooks/use-modal-focus-trap";
import { useNativeDialog } from "@/hooks/use-native-dialog";
import { isDrawerEscapeFocus } from "@/lib/finals/citation-navigation";
import styles from "./CitationDrawer.module.css";

function hasOpenTopLayer() {
  if (typeof document === "undefined") return false;
  if (document.querySelector("dialog[open]")) return true;
  try {
    return Boolean(document.querySelector(":popover-open"));
  } catch {
    return false;
  }
}

export function MobileCitationDialog({
  onClose,
  initialFocusRef,
  children,
}: {
  onClose: () => void;
  initialFocusRef: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const { dialogRef, dialogHandlers } = useNativeDialog({
    open: true,
    onClose,
    preventCancel: true,
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    const initial = initialFocusRef.current;
    if (dialog && initial && dialog.contains(initial)) initial.focus();
  }, [dialogRef, initialFocusRef]);

  return (
    <dialog
      ref={dialogRef}
      className={styles.mobileDialog}
      aria-modal="true"
      aria-labelledby="citation-drawer-title"
      closedby="any"
      tabIndex={-1}
      onKeyDown={(event) => {
        wrapModalTabFocus(event, dialogRef.current);
      }}
      {...dialogHandlers}
    >
      {children}
    </dialog>
  );
}

export function useDesktopDrawerEscape({
  isDesktop,
  onClose,
  asideRef,
  resizeHandleRef,
}: {
  isDesktop: boolean;
  onClose: () => void;
  asideRef: RefObject<HTMLElement | null>;
  resizeHandleRef?: RefObject<HTMLElement | null>;
}) {
  useEffect(() => {
    if (!isDesktop) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || hasOpenTopLayer()) return;
      if (
        !isDrawerEscapeFocus(
          event.target,
          document.activeElement,
          asideRef.current,
          resizeHandleRef?.current ?? null,
        )
      ) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isDesktop, onClose, asideRef, resizeHandleRef]);
}
