"use client";

import { useEffect, useState, type KeyboardEvent } from "react";
import { Ellipsis } from "lucide-react";
import { ModalDialog } from "./ConfirmDialog";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";

export type SavedExamMenuItem = {
  key: string;
  label: string;
  href?: string;
  disabled?: boolean;
  tone?: "default" | "danger";
  separatorBefore?: boolean;
};

function focusMenuItem(
  panel: HTMLDivElement | null,
  direction: "first" | "last" | "next" | "prev",
) {
  if (!panel) return;
  const items = Array.from(
    panel.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])'),
  );
  if (!items.length) return;
  if (direction === "first") {
    items[0].focus();
    return;
  }
  if (direction === "last") {
    items[items.length - 1].focus();
    return;
  }
  const index = items.indexOf(document.activeElement as HTMLElement);
  const nextIndex =
    direction === "next"
      ? (index + 1 + items.length) % items.length
      : (index - 1 + items.length) % items.length;
  items[nextIndex].focus();
}

export function SavedExamMenu({
  examTitle,
  items,
  onSelect,
}: {
  examTitle: string;
  items: SavedExamMenuItem[];
  onSelect: (key: string) => void;
}) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({
    placement: "bottom",
    align: "end",
  });
  const label = `More actions for ${examTitle}`;

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const panel = popoverRef.current;
      if (!panel || panel.contains(document.activeElement)) return;
      focusMenuItem(panel, "first");
    });
    return () => cancelAnimationFrame(frame);
  }, [open, popoverRef]);

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const panel = popoverRef.current as
      (HTMLDivElement & { showPopover?: () => void }) | null;
    if (!panel) return;
    if (!panel.matches(":popover-open")) {
      panel.showPopover?.();
    }
    requestAnimationFrame(() => {
      focusMenuItem(panel, event.key === "ArrowUp" ? "last" : "first");
    });
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const panel = popoverRef.current;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusMenuItem(panel, "next");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusMenuItem(panel, "prev");
    } else if (event.key === "Home") {
      event.preventDefault();
      focusMenuItem(panel, "first");
    } else if (event.key === "End") {
      event.preventDefault();
      focusMenuItem(panel, "last");
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  }

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        popoverTarget={id}
        className="icon-button saved-exam-menu-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        onKeyDown={handleTriggerKeyDown}
      >
        <Ellipsis size={18} aria-hidden="true" />
      </button>
      <div
        ref={popoverRef}
        id={id}
        popover="auto"
        className="app-popover app-popover-menu saved-exam-menu"
        data-align="end"
        role="menu"
        aria-label={label}
        onKeyDown={handleMenuKeyDown}
      >
        {items.map((item) => (
          <div key={item.key} role="none">
            {item.separatorBefore && (
              <hr className="app-popover-sep" role="separator" />
            )}
            {item.href ? (
              <a
                className={
                  "app-popover-item" +
                  (item.tone === "danger" ? " is-danger" : "")
                }
                href={item.href}
                role="menuitem"
                onClick={close}
              >
                {item.label}
              </a>
            ) : (
              <button
                type="button"
                className={
                  "app-popover-item" +
                  (item.tone === "danger" ? " is-danger" : "")
                }
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  close();
                  onSelect(item.key);
                }}
              >
                {item.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

function ReplaceQuestionForm({
  examTitle,
  questionCount,
  onClose,
  onConfirm,
}: {
  examTitle: string;
  questionCount: number;
  onClose: () => void;
  onConfirm: (questionNumber: number) => Promise<void>;
}) {
  const [questionNumber, setQuestionNumber] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const total = Math.max(1, questionCount);

  return (
    <form
      className="form-stack"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          await onConfirm(questionNumber);
          onClose();
        } catch (cause) {
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not create a replacement copy.",
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="app-dialog-copy">
        Choose a question in “{examTitle}” to replace. A new copy will be
        created with the updated question.
      </p>
      <label className="field">
        <span>Question number</span>
        <select
          autoFocus
          value={questionNumber}
          disabled={busy}
          onChange={(event) => setQuestionNumber(Number(event.target.value))}
        >
          {Array.from({ length: total }, (_, index) => (
            <option key={index + 1} value={index + 1}>
              Question {index + 1}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <div className="app-dialog-actions">
        <button
          type="button"
          className="button secondary"
          disabled={busy}
          onClick={onClose}
        >
          Cancel
        </button>
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Creating copy…" : "Create replacement copy"}
        </button>
      </div>
    </form>
  );
}

export function ReplaceQuestionDialog({
  open,
  examId,
  examTitle,
  questionCount,
  onClose,
  onConfirm,
}: {
  open: boolean;
  examId: string;
  examTitle: string;
  questionCount: number;
  onClose: () => void;
  onConfirm: (questionNumber: number) => Promise<void>;
}) {
  return (
    <ModalDialog open={open} title="Replace a question" onClose={onClose}>
      {open ? (
        <ReplaceQuestionForm
          key={`${examId}-${questionCount}`}
          examTitle={examTitle}
          questionCount={questionCount}
          onClose={onClose}
          onConfirm={onConfirm}
        />
      ) : null}
    </ModalDialog>
  );
}
