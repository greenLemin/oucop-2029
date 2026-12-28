"use client";

import { Fragment, useRef } from "react";
import type { RefObject } from "react";
import {
  Activity,
  ArrowLeft,
  Loader2,
  PanelLeftClose,
  Pencil,Pin,PinOff,
  RefreshCw,
  Search,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import {
  FilterStatusRegion,
  useFilterStatusAnnouncement,
} from "@/components/ui/status-announcer";
import { useModalFocusTrap } from "@/hooks/use-modal-focus-trap";
import type { Model, ResourceStatus, Thread } from "./types";

const MOBILE_DRAWER_INERT_SELECTORS = [".skip-link"] as const;

function threadGroup(thread: Thread) {
  if (thread.pinned) return "Pinned";
  const updated = new Date(Number(thread.updatedAt) || thread.updatedAt);
  if (!Number.isFinite(updated.getTime())) return "Earlier";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (updated >= today) return "Today";
  today.setDate(today.getDate() - 7);
  if (updated >= today) return "Previous 7 days";
  return updated.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

type Props = {
  children?: React.ReactNode;
  embedded?: boolean;
  backHref?: string;
  busy?: boolean;
  loadingThreads?: boolean;
  threadsStatus?: ResourceStatus;
  threadsError?: string;
  searchingThreads?: boolean;
  onRetryThreads?: () => void;
  loadingThreadId?: string | null;
  open: boolean;
  mobileOpen: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  threads: Thread[];
  currentId?: string;
  search: string;
  onSearchChange: (value: string) => void;
  onNewChat: () => void;
  onOpenThread: (id: string) => void;
  onPin:(thread:Thread)=>void;
  onRequestRename: (thread: Thread) => void;
  onRequestDelete: (thread: Thread) => void;
  owner: boolean;
  models: Model[];
  onOpenModelStatus: () => void;
};

export function ChatSidebar({
  children,
  embedded = false,
  backHref,
  busy,
  loadingThreads = false,
  threadsStatus,
  threadsError = "",
  searchingThreads = false,
  onRetryThreads,
  loadingThreadId = null,
  open,
  mobileOpen,
  returnFocusRef,
  onClose,
  threads,
  currentId,
  search,
  onSearchChange,
  onNewChat,
  onOpenThread,
  onPin,onRequestRename,
  onRequestDelete,
  owner,
  models,
  onOpenModelStatus,
}: Props) {
  const sidebarRef = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useModalFocusTrap({
    active: mobileOpen,
    containerRef: sidebarRef,
    initialFocusRef: closeButton,
    returnFocusRef,
    onEscape: onClose,
    inertSelectors: MOBILE_DRAWER_INERT_SELECTORS,
  });

  const resolvedThreadsStatus: ResourceStatus =
    threadsStatus ?? (loadingThreads ? "loading" : "ready");
  const showInitialSkeleton =
    resolvedThreadsStatus === "loading" && threads.length === 0;
  const hasThreadsError = resolvedThreadsStatus === "error";
  const resolvedThreadsError =
    threadsError.trim() ||
    (search.trim()
      ? "Could not search chats. Please try again."
      : "Could not load saved chats.");

  const verifiedCount = models.filter((m) => m.status === "verified").length;
  const searchStatus = useFilterStatusAnnouncement({
    count: threads.length,
    singular: "chat",
    plural: "chats",
    emptyMessage: search.trim() ? "No matching chats." : "No saved chats yet.",
    searchQuery: search,
    loading: showInitialSkeleton || searchingThreads,
    enabled: !hasThreadsError,
    immediateOnClear: false,
  });

  return (
    <>
      {mobileOpen && (
        <div
          className="chat-drawer-backdrop"
          aria-hidden="true"
          onClick={onClose}
        />
      )}
      <aside
        ref={sidebarRef}
        id="chat-history"
        className={
          "chat-sidebar" +
          (open ? " is-open" : " is-collapsed") +
          (mobileOpen ? " is-mobile-open" : "")
        }
        role={mobileOpen ? "dialog" : undefined}
        aria-modal={mobileOpen || undefined}
        aria-label="Chats"
      >
        <div className="chat-sidebar-top">
          {embedded ? (
            <h2 className="chat-sidebar-heading">Chats</h2>
          ) : (
            /* Plain <a> avoids Vinext 1.0.0-beta.5 <Link href="/"> RSC prefetch TypeError */
            <a href={backHref ?? "/"} className="chat-back">
              <ArrowLeft size={16} aria-hidden="true" />
              <span>{backHref ? "Back to course" : "Courses"}</span>
            </a>
          )}
          <button
            type="button"
            className="chat-icon-btn chat-sidebar-close-mobile"
            ref={closeButton}
            aria-label="Close sidebar"
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="chat-icon-btn chat-sidebar-close-desktop"
            aria-label="Hide sidebar"
            title="Hide sidebar"
            onClick={onClose}
          >
            <PanelLeftClose size={18} aria-hidden="true" />
          </button>
        </div>

        <button type="button" className="chat-new-btn" disabled={busy} onClick={onNewChat}>
          <SquarePen size={16} aria-hidden="true" />
          <span>New chat</span>
        </button>

        <div className={"chat-search-wrap" + (searchingThreads ? " is-searching" : "")}>
          <Search size={15} className="chat-search-icon" aria-hidden="true" />
          <input
            type="search"
            aria-label="Search chats"
            placeholder="Search chats"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
          />
          {searchingThreads && (
            <span
              className="chat-search-spinner"
              role="status"
              aria-label="Searching chats"
            >
              <Loader2 size={14} className="chat-spin" aria-hidden="true" />
              <span className="sr-only">Searching chats…</span>
            </span>
          )}
        </div>

        <FilterStatusRegion message={searchStatus} />

        <nav className="chat-thread-list" aria-label="Chat history">
          {showInitialSkeleton ? (
            <div className="chat-sidebar-skeleton" role="status" aria-label="Loading saved chats">
              <span className="chat-skeleton-row" style={{ width: "100%" }} aria-hidden="true" />
              <span className="chat-skeleton-row" style={{ width: "84%" }} aria-hidden="true" />
              <span className="chat-skeleton-row" style={{ width: "76%" }} aria-hidden="true" />
              <span className="sr-only">Loading saved chats…</span>
            </div>
          ) : hasThreadsError && threads.length === 0 ? (
            <div className="chat-sidebar-error-state" role="alert">
              <p className="chat-sidebar-error-text">{resolvedThreadsError}</p>
              {onRetryThreads && (
                <button
                  type="button"
                  className="chat-sidebar-retry"
                  onClick={onRetryThreads}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  <span>Retry</span>
                </button>
              )}
            </div>
          ) : threads.length === 0 ? (
            <p className="chat-sidebar-empty">
              {search.trim() ? "No matching chats." : "No saved chats yet."}
            </p>
          ) : (
            <>
              {hasThreadsError && (
                <div className="chat-sidebar-error-banner" role="alert">
                  <p className="chat-sidebar-error-text">{resolvedThreadsError}</p>
                  {onRetryThreads && (
                    <button
                      type="button"
                      className="chat-sidebar-retry"
                      onClick={onRetryThreads}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      <span>Retry</span>
                    </button>
                  )}
                </div>
              )}
              {threads.map((t, index) => {
                const isLoading = t.id === loadingThreadId;
                const group = threadGroup(t);
                return (
                <Fragment key={t.id}>
                {(!index || group !== threadGroup(threads[index - 1])) &&
                  <h3 className="chat-history-heading">{group}</h3>}
                <div
                  className={
                    "chat-thread-row" +
                    (t.id === currentId ? " is-active" : "") +
                    (isLoading ? " is-loading" : "")
                  }
                >
                  <button
                    type="button"
                    className="chat-thread-open" disabled={busy}
                    aria-current={t.id === currentId ? "page" : undefined}
                    aria-busy={isLoading || undefined}
                    onClick={() => {
                      onOpenThread(t.id);
                      if (window.matchMedia("(max-width: 767px)").matches) {
                        onClose();
                      }
                    }}
                  >
                    <span className="chat-thread-title">
                      {t.pinned?<Pin size={13} role="img" aria-label="Pinned"/>:null} {t.title || "New chat"}
                    </span>
                    {isLoading && (
                      <span className="chat-thread-loading-indicator">
                        <Loader2 size={14} className="chat-spin" aria-hidden="true" />
                        <span className="sr-only">Loading chat…</span>
                      </span>
                    )}
                  </button>
                  <div className="chat-thread-actions">
                    <button type="button" className="chat-thread-action" disabled={busy} onClick={()=>onPin(t)}
                      aria-label={(t.pinned?"Unpin ":"Pin ")+t.title} title={t.pinned?"Unpin":"Pin"}>
                      {t.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                    </button>
                    <button
                      type="button"
                      className="chat-thread-action" disabled={busy}
                      aria-label={"Rename " + (t.title || "chat")}
                      title="Rename"
                      onClick={() => onRequestRename(t)}
                    >
                      <Pencil size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="chat-thread-action is-danger" disabled={busy}
                      aria-label={"Delete " + (t.title || "chat")}
                      title="Delete"
                      onClick={() => onRequestDelete(t)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                </Fragment>
                );
              })}
            </>
          )}
        </nav>

        {(children || owner) && (
          <div className="chat-sidebar-footer">
            {children}
            {owner && (
              <button
                type="button"
                className="chat-status-btn"
                onClick={onOpenModelStatus}
              >
                <Activity size={15} aria-hidden="true" />
                <span>Model status</span>
                <span
                  className={
                    "chat-status-state " +
                    (verifiedCount > 0 ? "is-ready" : "is-warn")
                  }
                >
                  <span
                    className={
                      "chat-status-dot " +
                      (verifiedCount > 0 ? "is-ready" : "is-warn")
                    }
                    aria-hidden="true"
                  />
                  <span>{verifiedCount > 0 ? "Ready" : "Check"}</span>
                </span>
              </button>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
