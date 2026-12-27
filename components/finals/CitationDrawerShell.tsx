"use client";

import {
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { CircleAlert, ExternalLink, FileText, RotateCw, X } from "lucide-react";
import { wrapModalTabFocus } from "@/hooks/use-modal-focus-trap";
import { useNativeDialog } from "@/hooks/use-native-dialog";
import { isDrawerEscapeFocus } from "@/lib/finals/citation-navigation";
import { sourceLink } from "@/lib/finals/links";
import type { CitationRequest } from "./citation-drawer-context";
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

function MobileCitationShellDialog({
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

export type CitationDrawerShellProps = {
  mode: "loading" | "error";
  activeCitation: CitationRequest;
  currentPage: number;
  openNonce: number;
  isDesktop: boolean;
  drawerWidthPct: number;
  onRetry?: () => void;
  onClose: () => void;
};

export function CitationDrawerShell({
  mode,
  activeCitation,
  currentPage,
  openNonce,
  isDesktop,
  drawerWidthPct,
  onRetry,
  onClose,
}: CitationDrawerShellProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const desktopAsideRef = useRef<HTMLElement | null>(null);

  const resolvedTitle = activeCitation.label?.trim() || "Course document";
  const pdfPageUrl = sourceLink(activeCitation.course, {
    documentId: activeCitation.documentId,
    page: currentPage,
    label: resolvedTitle,
  });

  // Focus a control inside the shell when it mounts or changes citation/mode on desktop.
  useEffect(() => {
    if (!isDesktop) return;
    const target = mode === "error" && onRetry ? retryButtonRef : closeButtonRef;
    const frame = window.requestAnimationFrame(() => {
      target.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeCitation, openNonce, isDesktop, mode, onRetry]);

  // Desktop split view is non-modal; Escape closes it only when focus is inside the drawer shell.
  useEffect(() => {
    if (!isDesktop) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || hasOpenTopLayer()) return;
      if (
        !isDrawerEscapeFocus(
          event.target,
          document.activeElement,
          desktopAsideRef.current,
          null,
        )
      ) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isDesktop, onClose]);

  const shellContent = (
    <div
      className={styles.drawerSurface}
      data-citation-drawer="true"
      data-citation-drawer-shell={mode}
    >
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <FileText size={16} className={styles.titleIcon} aria-hidden="true" />
          <h2 id="citation-drawer-title" className={styles.title} title={resolvedTitle}>
            {resolvedTitle}
          </h2>
        </div>

        <div className={styles.headerActions}>
          <div className={styles.headerButtons}>
            <a
              href={pdfPageUrl}
              target="_blank"
              rel="noreferrer"
              className={styles.iconAction}
              aria-label={`Open ${resolvedTitle} in new tab`}
              title="Open PDF in new tab"
            >
              <ExternalLink size={16} aria-hidden="true" />
            </a>
            <button
              ref={closeButtonRef}
              type="button"
              className={styles.iconAction}
              aria-label="Close PDF drawer"
              title="Close (Esc)"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      <div className={styles.stage}>
        {mode === "loading" ? (
          <div className={styles.loadingState}>
            <p className={styles.shellCopy} role="status" aria-live="polite">
              Loading PDF viewer for {resolvedTitle} (page {currentPage})…
            </p>
            <div className={styles.errorPanelActions}>
              <a
                href={pdfPageUrl}
                target="_blank"
                rel="noreferrer"
                className={styles.retryBtnSecondary}
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>Open PDF in new tab</span>
              </a>
              <button
                type="button"
                className={styles.retryBtnSecondary}
                onClick={onClose}
              >
                Close
              </button>
            </div>
          </div>
        ) : (
          <div className={styles.errorPanel}>
            <CircleAlert size={20} className={styles.recoveryIcon} aria-hidden="true" />
            <div className={styles.shellMessage} role="alert">
              <p className={styles.shellTitle}>Could not load the PDF viewer</p>
              <p className={styles.shellCopy}>
                A network interruption or recent update prevented the citation viewer from loading.
                Your current session is still intact.
              </p>
            </div>
            <div className={styles.errorPanelActions}>
              {onRetry && (
                <button
                  ref={retryButtonRef}
                  type="button"
                  className={styles.retryBtn}
                  onClick={onRetry}
                >
                  <RotateCw size={14} aria-hidden="true" />
                  <span>Retry</span>
                </button>
              )}
              <a
                href={pdfPageUrl}
                target="_blank"
                rel="noreferrer"
                className={styles.retryBtnSecondary}
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>Open PDF in new tab</span>
              </a>
              <button
                type="button"
                className={styles.retryBtnSecondary}
                onClick={onClose}
              >
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  if (isDesktop) {
    return (
      <div
        className={styles.desktopOverlay}
        style={{ "--citation-drawer-width": `${drawerWidthPct}%` } as CSSProperties}
      >
        <div className={styles.desktopShellPane}>
          <aside
            ref={desktopAsideRef}
            tabIndex={-1}
            aria-label="PDF verification drawer"
            data-citation-drawer="true"
            style={{ height: "100%", width: "100%" }}
          >
            {shellContent}
          </aside>
        </div>
      </div>
    );
  }

  return (
    <MobileCitationShellDialog
      onClose={onClose}
      initialFocusRef={mode === "error" && onRetry ? retryButtonRef : closeButtonRef}
    >
      {shellContent}
    </MobileCitationShellDialog>
  );
}
