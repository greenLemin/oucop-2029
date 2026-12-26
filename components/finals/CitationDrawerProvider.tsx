/// <reference types="vite/client" />
"use client";

import {
  Suspense,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  clampPageNumber,
  DEFAULT_DRAWER_WIDTH_PCT,
} from "@/lib/finals/citation-navigation";
import type { CitationDrawerProps } from "./CitationDrawer";
import { CitationDrawerErrorBoundary } from "./CitationDrawerErrorBoundary";
import { CitationDrawerShell } from "./CitationDrawerShell";
import {
  CitationDrawerContext,
  type CitationDrawerContextValue,
  type CitationRequest,
} from "./citation-drawer-context";
import styles from "./CitationDrawer.module.css";

export { useCitationDrawer, type CitationRequest } from "./citation-drawer-context";

export type CitationDrawerModule = {
  default: ComponentType<CitationDrawerProps>;
};

export type CitationDrawerLoader = () => Promise<CitationDrawerModule>;

const defaultCitationDrawerLoader: CitationDrawerLoader = () =>
  import.meta.env.SSR
    ? Promise.resolve({ default: () => null })
    : import("./CitationDrawer");

function ResolvedCitationDrawer({
  drawerPromise,
  ...props
}: CitationDrawerProps & {
  drawerPromise: Promise<CitationDrawerModule>;
}) {
  const { default: CitationDrawerComponent } = use(drawerPromise);
  return <CitationDrawerComponent {...props} />;
}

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

export function CitationDrawerProvider({
  children,
  drawerLoader = defaultCitationDrawerLoader,
}: {
  children: ReactNode;
  drawerLoader?: CitationDrawerLoader;
}) {
  const isDesktop = useSyncExternalStore(
    subscribeDesktop,
    getDesktopSnapshot,
    getDesktopServerSnapshot,
  );
  const [activeCitation, setActiveCitation] = useState<CitationRequest | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [openNonce, setOpenNonce] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);
  const [drawerWidthPct, setDrawerWidthPct] = useState(DEFAULT_DRAWER_WIDTH_PCT);
  const [drawerPromise, setDrawerPromise] = useState<Promise<CitationDrawerModule> | null>(null);

  const triggerRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<HTMLElement | null>(null);
  const latestDrawerPromiseRef = useRef<Promise<CitationDrawerModule> | null>(null);
  const hasDrawerErrorRef = useRef(false);

  const startDrawerLoad = useCallback(() => {
    hasDrawerErrorRef.current = false;
    const nextPromise = drawerLoader();
    // Attach a rejection observer so rejections while closed/unmounted mark the load
    // failed without emitting unhandledrejection warnings, while keeping nextPromise rejected for use().
    nextPromise.catch(() => {
      if (latestDrawerPromiseRef.current === nextPromise) {
        hasDrawerErrorRef.current = true;
      }
    });
    latestDrawerPromiseRef.current = nextPromise;
    setDrawerPromise(nextPromise);
  }, [drawerLoader]);

  const handleDrawerError = useCallback(() => {
    hasDrawerErrorRef.current = true;
  }, []);

  const handleRetryDrawer = useCallback(() => {
    startDrawerLoad();
    setRetryNonce((nonce) => nonce + 1);
  }, [startDrawerLoad]);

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
      if (!latestDrawerPromiseRef.current || hasDrawerErrorRef.current) {
        startDrawerLoad();
      }
      setActiveCitation(request);
      setCurrentPage(nextPage);
      setOpenNonce((nonce) => nonce + 1);
    },
    [startDrawerLoad],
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

      {activeCitation && drawerPromise && (
        <CitationDrawerErrorBoundary
          resetKey={`${openNonce}:${retryNonce}`}
          onError={handleDrawerError}
          fallback={
            <CitationDrawerShell
              mode="error"
              activeCitation={activeCitation}
              currentPage={currentPage}
              openNonce={openNonce}
              isDesktop={isDesktop}
              drawerWidthPct={drawerWidthPct}
              onRetry={handleRetryDrawer}
              onClose={closeCitation}
            />
          }
        >
          <Suspense
            fallback={
              <CitationDrawerShell
                mode="loading"
                activeCitation={activeCitation}
                currentPage={currentPage}
                openNonce={openNonce}
                isDesktop={isDesktop}
                drawerWidthPct={drawerWidthPct}
                onClose={closeCitation}
              />
            }
          >
            <ResolvedCitationDrawer
              drawerPromise={drawerPromise}
              activeCitation={activeCitation}
              currentPage={currentPage}
              openNonce={openNonce}
              isDesktop={isDesktop}
              drawerWidthPct={drawerWidthPct}
              onPageChange={setCurrentPage}
              onDrawerWidthChange={setDrawerWidthPct}
              onClose={closeCitation}
            />
          </Suspense>
        </CitationDrawerErrorBoundary>
      )}
    </CitationDrawerContext.Provider>
  );
}
