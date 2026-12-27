"use client";

import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { Ellipsis } from "lucide-react";
import { FormFieldError } from "@/components/ui/form-field-error";
import {
  NativeDialogFormActions,
  useAsyncDialogAction,
} from "@/components/ui/native-modal-dialog";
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

function focusMenuItem(panel: HTMLDivElement | null, direction: "first" | "last" | "next" | "prev") {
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
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({ placement: "bottom", align: "end" });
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
    const panel = popoverRef.current as (HTMLDivElement & { showPopover?: () => void }) | null;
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
        aria-controls={id}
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
            {item.separatorBefore && <hr className="app-popover-sep" role="separator" />}
            {item.href ? (
              <a
                className={"app-popover-item" + (item.tone === "danger" ? " is-danger" : "")}
                href={item.href}
                role="menuitem"
                onClick={close}
              >
                {item.label}
              </a>
            ) : (
              <button
                type="button"
                className={"app-popover-item" + (item.tone === "danger" ? " is-danger" : "")}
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
  onBusyChange,
}: {
  examTitle: string;
  questionCount: number;
  onClose: () => void;
  onConfirm: (questionNumber: number) => Promise<void>;
  onBusyChange: (busy: boolean) => void;
}) {
  const [questionNumber, setQuestionNumber] = useState(1);
  const errorId = useId();
  const { busy, error, run } = useAsyncDialogAction({
    fallbackMessage: "Could not create a replacement copy.",
    onBusyChange,
  });
  const total = Math.max(1, questionCount);

  return (
    <form
      className="form-stack"
      onSubmit={(event) => {
        event.preventDefault();
        void run(() => onConfirm(questionNumber), { onSuccess: onClose });
      }}
    >
      <p className="app-dialog-copy">
        Choose a question in “{examTitle}” to replace. A new copy will be created with the updated
        question.
      </p>
      <label className="field">
        <span>Question number</span>
        <select
          autoFocus
          data-autofocus=""
          value={questionNumber}
          disabled={busy}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setQuestionNumber(Number(event.target.value))}
        >
          {Array.from({ length: total }, (_, index) => (
            <option key={index + 1} value={index + 1}>
              Question {index + 1}
            </option>
          ))}
        </select>
      </label>
      <FormFieldError id={errorId} message={error} className="notice error" />
      <NativeDialogFormActions
        variant="app"
        busy={busy}
        submitLabel="Create replacement copy"
        busyLabel="Creating copy…"
        onCancel={onClose}
      />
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
  const [busy, setBusy] = useState(false);

  return (
    <ModalDialog
      open={open}
      title="Replace a question"
      locked={busy}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      {open ? (
        <ReplaceQuestionForm
          key={`${examId}-${questionCount}`}
          examTitle={examTitle}
          questionCount={questionCount}
          onClose={onClose}
          onConfirm={onConfirm}
          onBusyChange={setBusy}
        />
      ) : null}
    </ModalDialog>
  );
}
