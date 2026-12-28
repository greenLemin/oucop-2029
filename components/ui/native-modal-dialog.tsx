"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { FormFieldError } from "@/components/ui/form-field-error";
import { ScrollRegion } from "@/components/ui/scroll-region";
import { wrapModalTabFocus } from "@/hooks/use-modal-focus-trap";
import { useNativeDialog } from "@/hooks/use-native-dialog";

export type NativeDialogVariant = "app" | "chat";

type DialogVariantClasses = {
  dialog: string;
  head: string;
  closeButton: string;
  body: string;
  copy: string;
  error: string;
  actions: string;
  cancelButton: string;
  dangerButton: string;
  primaryButton: string;
};

const DIALOG_VARIANT_CLASSES: Record<NativeDialogVariant, DialogVariantClasses> = {
  app: {
    dialog: "app-dialog",
    head: "app-dialog-head",
    closeButton: "icon-button ghost",
    body: "app-dialog-body",
    copy: "app-dialog-copy",
    error: "notice error app-dialog-error",
    actions: "app-dialog-actions",
    cancelButton: "button secondary",
    dangerButton: "button danger",
    primaryButton: "button primary",
  },
  chat: {
    dialog: "chat-dialog",
    head: "chat-dialog-head",
    closeButton: "chat-icon-btn",
    body: "chat-dialog-body",
    copy: "chat-dialog-copy",
    error: "chat-dialog-error",
    actions: "chat-dialog-actions",
    cancelButton: "chat-btn-secondary",
    dangerButton: "chat-btn-danger",
    primaryButton: "chat-btn-primary",
  },
};

export function useAsyncDialogAction({
  fallbackMessage = "Could not complete this action.",
  onBusyChange,
}: {
  fallbackMessage?: string;
  onBusyChange?: (busy: boolean) => void;
} = {}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const onBusyChangeRef = useRef(onBusyChange);

  useEffect(() => {
    onBusyChangeRef.current = onBusyChange;
  }, [onBusyChange]);

  useEffect(() => {
    return () => {
      if (busyRef.current) {
        busyRef.current = false;
        onBusyChangeRef.current?.(false);
      }
    };
  }, []);

  const clearError = useCallback(() => {
    setError("");
  }, []);

  const run = useCallback(
    async (
      action: () => Promise<void> | void,
      options?: {
        fallbackMessage?: string;
        onSuccess?: () => void;
      },
    ) => {
      if (busyRef.current) return false;
      busyRef.current = true;
      setBusy(true);
      onBusyChangeRef.current?.(true);
      setError("");
      try {
        await action();
        options?.onSuccess?.();
        return true;
      } catch (cause) {
        setError(
          cause instanceof Error
            ? cause.message
            : (options?.fallbackMessage ?? fallbackMessage),
        );
        return false;
      } finally {
        busyRef.current = false;
        setBusy(false);
        onBusyChangeRef.current?.(false);
      }
    },
    [fallbackMessage],
  );

  return { busy, error, clearError, run };
}

export type NativeModalDialogProps = {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  variant?: NativeDialogVariant;
  wide?: boolean;
  locked?: boolean;
  ariaDescribedBy?: string;
};

export function NativeModalDialog({
  open,
  title,
  onClose,
  children,
  variant = "app",
  wide = false,
  locked = false,
  ariaDescribedBy,
}: NativeModalDialogProps) {
  const titleId = useId();
  const { dialogRef, dialogHandlers } = useNativeDialog({
    open,
    locked,
    onClose,
  });
  const classes = DIALOG_VARIANT_CLASSES[variant];

  return (
    <dialog
      ref={dialogRef}
      className={classes.dialog + (wide ? " is-wide" : "")}
      aria-labelledby={titleId}
      aria-describedby={ariaDescribedBy}
      aria-modal="true"
      closedby={locked ? "none" : "any"}
      onKeyDown={(event) => {
        wrapModalTabFocus(event, event.currentTarget);
      }}
      {...dialogHandlers}
    >
      <div className={classes.head}>
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className={classes.closeButton}
          aria-label={"Close " + title}
          disabled={locked}
          onClick={onClose}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <ScrollRegion
        className={classes.body}
        role="region"
        aria-labelledby={titleId}
        style={{ overscrollBehavior: "contain" }}
      >
        {children}
      </ScrollRegion>
    </dialog>
  );
}

export function NativeDialogFormActions({
  variant = "app",
  busy,
  cancelLabel = "Cancel",
  submitLabel,
  busyLabel,
  submitDisabled = false,
  onCancel,
}: {
  variant?: NativeDialogVariant;
  busy: boolean;
  cancelLabel?: string;
  submitLabel: string;
  busyLabel?: string;
  submitDisabled?: boolean;
  onCancel: () => void;
}) {
  const classes = DIALOG_VARIANT_CLASSES[variant];

  return (
    <div className={classes.actions}>
      <button
        type="button"
        className={classes.cancelButton}
        disabled={busy}
        onClick={onCancel}
      >
        {cancelLabel}
      </button>
      <button
        type="submit"
        className={classes.primaryButton}
        disabled={busy || submitDisabled}
      >
        {busy && busyLabel ? busyLabel : submitLabel}
      </button>
    </div>
  );
}

export type NativeConfirmDialogProps = {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmDisabled?: boolean;
  tone?: "danger" | "primary";
  variant?: NativeDialogVariant;
  autoFocusCancel?: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void> | void;
};

export function NativeConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  confirmDisabled = false,
  tone = "danger",
  variant = "app",
  autoFocusCancel = true,
  onClose,
  onConfirm,
}: NativeConfirmDialogProps) {
  const errorId = useId();
  const messageId = useId();
  const { busy, error, clearError, run } = useAsyncDialogAction();
  const classes = DIALOG_VARIANT_CLASSES[variant];

  const dismiss = () => {
    if (busy) return;
    clearError();
    onClose();
  };

  return (
    <NativeModalDialog
      open={open}
      title={title}
      variant={variant}
      locked={busy}
      ariaDescribedBy={error ? `${messageId} ${errorId}` : messageId}
      onClose={dismiss}
    >
      <p id={messageId} className={classes.copy}>{message}</p>
      <FormFieldError id={errorId} message={error} className={classes.error} />
      <div className={classes.actions}>
        <button
          type="button"
          className={classes.cancelButton}
          autoFocus={autoFocusCancel}
          data-autofocus={autoFocusCancel ? "" : undefined}
          disabled={busy}
          onClick={dismiss}
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          className={tone === "danger" ? classes.dangerButton : classes.primaryButton}
          disabled={busy || confirmDisabled}
          aria-describedby={error ? errorId : undefined}
          onClick={() => {
            void run(onConfirm, {
              onSuccess: () => {
                clearError();
                onClose();
              },
            });
          }}
        >
          {busy ? "Working…" : confirmLabel}
        </button>
      </div>
    </NativeModalDialog>
  );
}
