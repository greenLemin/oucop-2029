"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { FlaskConical, Search, X } from "lucide-react";
import { wrapModalTabFocus } from "@/hooks/use-modal-focus-trap";
import { useNativeDialog } from "@/hooks/use-native-dialog";
import {
  filterLabValues,
  formatLabDisplayName,
  formatLabRange,
  LAB_CATEGORIES,
  type LabCategoryId,
  type LabUnitSystem,
} from "@/lib/finals/lab-values";
import styles from "./LabValuesDrawer.module.css";

const DESKTOP_MEDIA_QUERY = "(min-width: 1024px)";

function subscribeDesktopViewport(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(DESKTOP_MEDIA_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function getDesktopViewportSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia(DESKTOP_MEDIA_QUERY).matches;
}

function getServerDesktopSnapshot(): boolean {
  return true;
}

function hasOpenTopLayer(): boolean {
  if (typeof document === "undefined") return false;
  if (document.querySelector("dialog[open]")) return true;
  try {
    return Boolean(document.querySelector(":popover-open"));
  } catch {
    return false;
  }
}

function MobileLabDialog({
  drawerId,
  onClose,
  initialFocusRef,
  children,
}: {
  drawerId: string;
  onClose: () => void;
  initialFocusRef: RefObject<HTMLInputElement | null>;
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
    if (dialog && initial && dialog.contains(initial)) {
      initial.focus();
    }
  }, [dialogRef, initialFocusRef]);

  return (
    <dialog
      ref={dialogRef}
      id={drawerId}
      className={styles.mobileDialog}
      data-lab-drawer="true"
      aria-modal="true"
      aria-labelledby="lab-drawer-title"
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

export type LabValuesDrawerProps = {
  open: boolean;
  drawerId: string;
  onClose: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
};

export function LabValuesDrawer({
  open,
  drawerId,
  onClose,
  triggerRef,
}: LabValuesDrawerProps) {
  const isDesktop = useSyncExternalStore(
    subscribeDesktopViewport,
    getDesktopViewportSnapshot,
    getServerDesktopSnapshot,
  );
  const [query, setQuery] = useState("");
  const [unit, setUnit] = useState<LabUnitSystem>("conventional");
  const [category, setCategory] = useState<LabCategoryId | "all">("all");
  const desktopAsideRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const handleClose = useCallback(() => {
    onClose();
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        triggerRef?.current?.focus();
      });
    }
  }, [onClose, triggerRef]);

  // Focus the search input when opening on desktop.
  useEffect(() => {
    if (!open || !isDesktop) return;
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, isDesktop]);

  // Desktop drawer is non-modal: Escape closes it when focus is inside the drawer.
  useEffect(() => {
    if (!open || !isDesktop) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || hasOpenTopLayer()) return;
      const aside = desktopAsideRef.current;
      if (!aside) return;
      const targetNode = event.target instanceof Node ? event.target : null;
      const activeNode = document.activeElement;
      const focusInside =
        (targetNode !== null && aside.contains(targetNode)) ||
        (activeNode !== null && aside.contains(activeNode));
      if (!focusInside) return;
      event.preventDefault();
      handleClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, isDesktop, handleClose]);

  const filtered = useMemo(() => filterLabValues(query, category), [query, category]);
  const hasQuery = query.trim().length > 0;

  if (!open) return null;

  const drawerContent = (
    <div className={styles.drawerSurface}>
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <FlaskConical size={17} className={styles.titleIcon} aria-hidden="true" />
          <h2 id="lab-drawer-title" className={styles.title}>
            Lab values
          </h2>
        </div>
        <button
          type="button"
          className={styles.closeButton}
          aria-label="Close Lab values"
          onClick={handleClose}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <div className={styles.controls}>
        <div className={styles.searchWrap}>
          <Search size={16} className={styles.searchIcon} aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            className={styles.searchInput}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search lab values (e.g. K+, INR, vanc)…"
            aria-label="Search lab values"
            autoComplete="off"
            spellCheck={false}
          />
          {hasQuery && (
            <button
              type="button"
              className={styles.clearSearchButton}
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className={styles.unitToggle} role="group" aria-label="Unit system">
          <button
            type="button"
            className={styles.unitButton}
            aria-pressed={unit === "conventional"}
            onClick={() => setUnit("conventional")}
          >
            Conventional
          </button>
          <button
            type="button"
            className={styles.unitButton}
            aria-pressed={unit === "si"}
            onClick={() => setUnit("si")}
          >
            SI
          </button>
        </div>

        <div className={styles.chips} role="group" aria-label="Lab panel category">
          <button
            type="button"
            className={styles.chip}
            aria-pressed={category === "all"}
            onClick={() => setCategory("all")}
          >
            All
          </button>
          {LAB_CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              className={styles.chip}
              aria-pressed={category === cat.id}
              onClick={() => setCategory(cat.id)}
            >
              {cat.label}
            </button>
          ))}
        </div>
      </div>

      <div className={styles.body}>
        {filtered.length > 0 ? (
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col" className={styles.colAnalyte}>
                  Analyte
                </th>
                <th scope="col" className={styles.colReference}>
                  Reference
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((entry, idx) => (
                <tr
                  key={entry.id}
                  className={hasQuery && idx === 0 ? styles.topMatchRow : undefined}
                >
                  <td className={styles.analyteCell}>
                    <span className={styles.analyteName}>
                      {formatLabDisplayName(entry)}
                    </span>
                    {entry.note && <span className={styles.analyteNote}>{entry.note}</span>}
                  </td>
                  <td className={styles.rangeCell}>{formatLabRange(entry, unit)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className={styles.emptyState} role="status">
            <p>No lab values match &ldquo;{query.trim()}&rdquo;.</p>
            <button
              type="button"
              className={styles.resetButton}
              onClick={() => {
                setQuery("");
                setCategory("all");
                searchInputRef.current?.focus();
              }}
            >
              Reset filters
            </button>
          </div>
        )}
      </div>
    </div>
  );

  if (isDesktop) {
    return (
      <aside
        ref={desktopAsideRef}
        id={drawerId}
        className={styles.desktopSheet}
        data-lab-drawer="true"
        aria-labelledby="lab-drawer-title"
        tabIndex={-1}
      >
        {drawerContent}
      </aside>
    );
  }

  return (
    <MobileLabDialog
      drawerId={drawerId}
      onClose={handleClose}
      initialFocusRef={searchInputRef}
    >
      {drawerContent}
    </MobileLabDialog>
  );
}
