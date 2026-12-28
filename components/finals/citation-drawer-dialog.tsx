"use client";

import { useEffect, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { wrapModalTabFocus } from "@/hooks/use-modal-focus-trap";
import { useNativeDialog } from "@/hooks/use-native-dialog";
import { isDrawerEscapeFocus } from "@/lib/finals/citation-navigation";
import styles from "./CitationDrawer.module.css";

const DESKTOP_MEDIA_QUERY = "(min-width: 1024px)";

function subscribeDesktopViewport(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const media = window.matchMedia(DESKTOP_MEDIA_QUERY);
  media.addEventListener("change", onChange);
  window.addEventListener("resize", onChange);
  return () => {
    media.removeEventListener("change", onChange);
    window.removeEventListener("resize", onChange);
  };
}

const getDesktopViewportSnapshot = () =>
  typeof window === "undefined" || typeof window.matchMedia !== "function"
    ? true
    : window.matchMedia(DESKTOP_MEDIA_QUERY).matches;

const getServerDesktopSnapshot = () => true;

export function useDesktopViewport(): boolean {
  return useSyncExternalStore(
    subscribeDesktopViewport,
    getDesktopViewportSnapshot,
    getServerDesktopSnapshot,
  );
}

function hasOpenTopLayer() {
  if (typeof document === "undefined") return false;
  if (document.querySelector("dialog[open]")) return true;
  try {
    return Boolean(document.querySelector(":popover-open"));
  } catch {
    return false;
  }
}

export type MobileDrawerDialogProps = {
  id?: string;
  className?: string;
  ariaLabelledBy: string;
  onClose: () => void;
  initialFocusRef: RefObject<HTMLElement | null>;
  children: ReactNode;
  [key: `data-${string}`]: string | undefined;
};

export function MobileDrawerDialog({
  id,
  className,
  ariaLabelledBy,
  onClose,
  initialFocusRef,
  children,
  ...dataAttributes
}: MobileDrawerDialogProps) {
  const { dialogRef, dialogHandlers } = useNativeDialog({ open: true, onClose, preventCancel: true });

  useEffect(() => {
    const dialog = dialogRef.current;
    const initial = initialFocusRef.current;
    if (dialog && initial && dialog.contains(initial)) initial.focus();
  }, [dialogRef, initialFocusRef]);

  return (
    <dialog
      ref={dialogRef}
      id={id}
      className={className}
      aria-modal="true"
      aria-labelledby={ariaLabelledBy}
      closedby="any"
      tabIndex={-1}
      onKeyDown={(event) => wrapModalTabFocus(event, dialogRef.current)}
      {...dataAttributes}
      {...dialogHandlers}
    >
      {children}
    </dialog>
  );
}

export function MobileCitationDialog(props: {
  onClose: () => void;
  initialFocusRef: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  return (
    <MobileDrawerDialog
      className={styles.mobileDialog}
      ariaLabelledBy="citation-drawer-title"
      {...props}
    />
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
