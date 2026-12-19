"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";

function outsideDialog(
  event: React.MouseEvent<HTMLDialogElement>,
  dialog: HTMLDialogElement,
) {
  const rect = dialog.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

export function ModalDialog({
  open,
  title,
  onClose,
  children,
  wide = false,
  locked = false,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  locked?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const pointerDownOutside = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={"app-dialog" + (wide ? " is-wide" : "")}
      aria-labelledby={titleId}
      closedby="any"
      onClose={onClose}
      onCancel={(event) => {
        if (locked) event.preventDefault();
      }}
      onPointerDown={(event) => {
        const el = ref.current;
        pointerDownOutside.current = Boolean(
          el && el.open && outsideDialog(event, el),
        );
      }}
      onClick={(event) => {
        const el = ref.current;
        if (
          !locked &&
          el &&
          el.open &&
          pointerDownOutside.current &&
          outsideDialog(event, el)
        ) {
          onClose();
        }
        pointerDownOutside.current = false;
      }}
    >
      <div className="app-dialog-head">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon-button ghost"
          aria-label={"Close " + title}
          disabled={locked}
          onClick={onClose}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div
        className="app-dialog-body"
        style={{ overscrollBehavior: "contain" }}
      >
        {children}
      </div>
    </dialog>
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "danger",
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  onClose: () => void;
  onConfirm: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleConfirm() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onConfirm();
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not complete this action.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalDialog
      open={open}
      title={title}
      locked={busy}
      onClose={() => {
        if (!busy) {
          setError("");
          onClose();
        }
      }}
    >
      <p className="app-dialog-copy">{message}</p>
      {error && (
        <p className="notice error app-dialog-error" role="alert">
          {error}
        </p>
      )}
      <div className="app-dialog-actions">
        <button
          type="button"
          className="button secondary"
          autoFocus
          disabled={busy}
          onClick={() => {
            setError("");
            onClose();
          }}
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          className={tone === "danger" ? "button danger" : "button primary"}
          disabled={busy}
          onClick={() => void handleConfirm()}
        >
          {busy ? "Working…" : confirmLabel}
        </button>
      </div>
    </ModalDialog>
  );
}

function RenameForm({
  label,
  initialValue,
  maxLength,
  onClose,
  onSave,
}: {
  label: string;
  initialValue: string;
  maxLength: number;
  onClose: () => void;
  onSave: (value: string) => Promise<void>;
}) {
  const [value, setValue] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <form
      className="form-stack"
      onSubmit={async (event) => {
        event.preventDefault();
        const trimmed = value.trim();
        if (!trimmed || busy) return;
        setBusy(true);
        setError("");
        try {
          await onSave(trimmed);
          onClose();
        } catch (cause) {
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not save the new name.",
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="field">
        <span>{label}</span>
        <input
          type="text"
          required
          maxLength={maxLength}
          autoFocus
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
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
        <button
          type="submit"
          className="button primary"
          disabled={busy || !value.trim()}
        >
          {busy ? "Saving…" : "Save name"}
        </button>
      </div>
    </form>
  );
}

export function RenameDialog({
  open,
  title = "Rename",
  label = "Name",
  initialValue,
  maxLength = 80,
  onClose,
  onSave,
}: {
  open: boolean;
  title?: string;
  label?: string;
  initialValue: string;
  maxLength?: number;
  onClose: () => void;
  onSave: (value: string) => Promise<void>;
}) {
  return (
    <ModalDialog open={open} title={title} onClose={onClose}>
      {open ? (
        <RenameForm
          key={initialValue}
          label={label}
          initialValue={initialValue}
          maxLength={maxLength}
          onClose={onClose}
          onSave={onSave}
        />
      ) : null}
    </ModalDialog>
  );
}
