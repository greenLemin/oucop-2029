"use client";

import { useId, useState, type ReactNode } from "react";
import { FormFieldError } from "@/components/ui/form-field-error";
import {
  NativeConfirmDialog,
  NativeDialogFormActions,
  NativeModalDialog,
  useAsyncDialogAction,
} from "@/components/ui/native-modal-dialog";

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
  return (
    <NativeModalDialog
      variant="app"
      open={open}
      title={title}
      onClose={onClose}
      wide={wide}
      locked={locked}
    >
      {children}
    </NativeModalDialog>
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  confirmDisabled = false,
  tone = "danger",
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmDisabled?: boolean;
  tone?: "danger" | "primary";
  onClose: () => void;
  onConfirm: () => Promise<void> | void;
}) {
  return (
    <NativeConfirmDialog
      variant="app"
      open={open}
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      cancelLabel={cancelLabel}
      confirmDisabled={confirmDisabled}
      tone={tone}
      onClose={onClose}
      onConfirm={onConfirm}
    />
  );
}

function RenameForm({
  label,
  initialValue,
  maxLength,
  onClose,
  onSave,
  onBusyChange,
}: {
  label: string;
  initialValue: string;
  maxLength: number;
  onClose: () => void;
  onSave: (value: string) => Promise<void>;
  onBusyChange: (busy: boolean) => void;
}) {
  const [value, setValue] = useState(initialValue);
  const errorId = useId();
  const { busy, error, run } = useAsyncDialogAction({
    fallbackMessage: "Could not save the new name.",
    onBusyChange,
  });

  return (
    <form
      className="form-stack"
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = value.trim();
        if (!trimmed) return;
        void run(() => onSave(trimmed), { onSuccess: onClose });
      }}
    >
      <label className="field">
        <span>{label}</span>
        <input
          type="text"
          required
          maxLength={maxLength}
          autoFocus
          data-autofocus=""
          value={value}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <FormFieldError id={errorId} message={error} className="notice error" />
      <NativeDialogFormActions
        variant="app"
        busy={busy}
        submitLabel="Save name"
        busyLabel="Saving…"
        submitDisabled={!value.trim()}
        onCancel={onClose}
      />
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
  const [busy, setBusy] = useState(false);

  return (
    <ModalDialog
      open={open}
      title={title}
      locked={busy}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      {open ? (
        <RenameForm
          key={initialValue}
          label={label}
          initialValue={initialValue}
          maxLength={maxLength}
          onClose={onClose}
          onSave={onSave}
          onBusyChange={setBusy}
        />
      ) : null}
    </ModalDialog>
  );
}
