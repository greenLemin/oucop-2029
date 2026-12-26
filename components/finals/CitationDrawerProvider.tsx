/// <reference types="vite/client" />
"use client";

import dynamic from "next/dynamic";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  clampPageNumber,
  DEFAULT_DRAWER_WIDTH_PCT,
} from "@/lib/finals/citation-navigation";
import {
  CitationDrawerContext,
  type CitationDrawerContextValue,
  type CitationRequest,
} from "./citation-drawer-context";
import styles from "./CitationDrawer.module.css";

export { useCitationDrawer, type CitationRequest } from "./citation-drawer-context";

const LazyCitationDrawer = dynamic(
  () => (import.meta.env.SSR ? Promise.resolve(() => null) : import("./CitationDrawer")),
  { ssr: false },
);

const DESKTOP_QUERY = "(min-width: 1024px)";

function subscribeDesktop(callback: () => void) {
  if (typeof window === "undefined") return () => {};
  const mql = window.matchMedia(DESKTOP_QUERY);
  mql.addEventListener("change", callback);
  window.addEventListener("resize", callback);
  return () => {
    mql.removeEventListener("change", callback);
    window.removeEventListener("resize", callback);
  };
}

function getDesktopSnapshot() {
  if (typeof window === "undefined") return true;
  return window.matchMedia(DESKTOP_QUERY).matches;
}

function getDesktopServerSnapshot() {
  return true;
}

export function CitationDrawerProvider({ children }: { children: ReactNode }) {
  const isDesktop = useSyncExternalStore(
    subscribeDesktop,
    getDesktopSnapshot,
    getDesktopServerSnapshot,
  );
  const [activeCitation, setActiveCitation] = useState<CitationRequest | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [openNonce, setOpenNonce] = useState(0);
  const [drawerWidthPct, setDrawerWidthPct] = useState(DEFAULT_DRAWER_WIDTH_PCT);

  const triggerRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<HTMLElement | null>(null);

  const closeCitation = useCallback(() => {
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger) pendingFocusRef.current = trigger;
    setActiveCitation(null);
  }, []);

  const openCitation = useCallback(
    (request: CitationRequest, trigger?: HTMLElement | null) => {
      const targetTrigger =
        trigger ??
        (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
      if (targetTrigger && !targetTrigger.closest("[data-citation-drawer]")) {
        triggerRef.current = targetTrigger;
      }
      const requestedPage =
        request.page && Number.isInteger(request.page) && request.page > 0 ? request.page : 1;
      const nextPage = clampPageNumber(requestedPage, null);
      pendingFocusRef.current = null;
      setActiveCitation(request);
      setCurrentPage(nextPage);
      setOpenNonce((nonce) => nonce + 1);
    },
    [],
  );

  // Restore focus to the triggering pill after the drawer (and modal top layer) unmounts.
  useEffect(() => {
    if (activeCitation) return;
    const trigger = pendingFocusRef.current;
    if (!trigger) return;
    pendingFocusRef.current = null;
    if (trigger.isConnected) trigger.focus();
  }, [activeCitation]);

  const contextValue = useMemo<CitationDrawerContextValue>(
    () => ({
      activeCitation,
      currentPage,
      openCitation,
      closeCitation,
    }),
    [activeCitation, currentPage, openCitation, closeCitation],
  );

  const isOpen = Boolean(activeCitation);
  const shellStyle =
    isOpen && isDesktop
      ? ({ "--citation-drawer-width": `${drawerWidthPct}%` } as CSSProperties)
      : undefined;

  return (
    <CitationDrawerContext.Provider value={contextValue}>
      <div
        className={
          styles.workspaceShell + (isOpen && isDesktop ? ` ${styles.workspaceShellOpen}` : "")
        }
        style={shellStyle}
      >
        {children}
      </div>

      {activeCitation && (
        <LazyCitationDrawer
          activeCitation={activeCitation}
          currentPage={currentPage}
          openNonce={openNonce}
          isDesktop={isDesktop}
          drawerWidthPct={drawerWidthPct}
          onPageChange={setCurrentPage}
          onDrawerWidthChange={setDrawerWidthPct}
          onClose={closeCitation}
        />
      )}
    </CitationDrawerContext.Provider>
  );
}
