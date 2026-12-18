"use client";

import type { ReactNode } from "react";
import { AlertCircle, RotateCcw, X } from "lucide-react";
import styles from "./async-state.module.css";

export function AsyncLoadingState({
  label,
  detail,
  lines = 2,
  compact = false,
  className,
}: {
  label: string;
  detail?: string;
  lines?: number;
  compact?: boolean;
  className?: string;
}) {
  const count = Math.max(0, Math.min(5, lines));
  return (
    <div
      className={[styles.loading, compact ? styles.compact : "", className ?? ""]
        .filter(Boolean)
        .join(" ")}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className={styles.loadingHeader}>
        <p className={styles.loadingLabel}>{label}</p>
        {detail && <p className={styles.loadingDetail}>{detail}</p>}
      </div>
      {count > 0 && (
        <div className={styles.skeletonLines} aria-hidden="true">
          {Array.from({ length: count }, (_, idx) => (
            <div className={styles.skeletonLine} key={idx} />
          ))}
        </div>
      )}
    </div>
  );
}

export type EmptyAction = {
  label: string;
  href?: string;
  onClick?: () => void;
  variant?: "primary" | "secondary";
  disabled?: boolean;
};

function renderEmptyAction(action: EmptyAction, key: string) {
  const cls = action.variant === "primary" ? styles.btnPrimary : styles.btnSecondary;
  if (action.href) {
    return (
      <a key={key} className={cls} href={action.href}>
        {action.label}
      </a>
    );
  }
  return (
    <button
      key={key}
      type="button"
      className={cls}
      onClick={action.onClick}
      disabled={action.disabled}
    >
      {action.label}
    </button>
  );
}

export function ActionEmptyState({
  title,
  description,
  action,
  secondaryAction,
  compact = false,
  className,
  children,
}: {
  title: string;
  description?: string;
  action?: EmptyAction;
  secondaryAction?: EmptyAction;
  compact?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div
      className={[styles.empty, compact ? styles.compact : "", className ?? ""]
        .filter(Boolean)
        .join(" ")}
    >
      <h3 className={styles.emptyTitle}>{title}</h3>
      {description && <p className={styles.emptyDescription}>{description}</p>}
      {children}
      {(action || secondaryAction) && (
        <div className={styles.emptyActions}>
          {action && renderEmptyAction(action, "primary")}
          {secondaryAction && renderEmptyAction(secondaryAction, "secondary")}
        </div>
      )}
    </div>
  );
}

export function RecoverableErrorBanner({
  message,
  title,
  onRetry,
  retryLabel = "Retry",
  retrying = false,
  onDismiss,
  dismissLabel = "Dismiss",
  compact = false,
  className,
}: {
  message: string;
  title?: string;
  onRetry?: () => void;
  retryLabel?: string;
  retrying?: boolean;
  onDismiss?: () => void;
  dismissLabel?: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={[styles.error, compact ? styles.compact : "", className ?? ""]
        .filter(Boolean)
        .join(" ")}
    >
      <div className={styles.errorMain}>
        <AlertCircle size={16} className={styles.errorIcon} aria-hidden="true" />
        <div className={styles.errorCopy}>
          {title && <p className={styles.errorTitle}>{title}</p>}
          <p className={styles.errorMessage}>{message}</p>
        </div>
      </div>
      {(onRetry || onDismiss) && (
        <div className={styles.errorActions}>
          {onRetry && (
            <button
              type="button"
              className={styles.btnSecondary}
              onClick={onRetry}
              disabled={retrying}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>{retrying ? "Retrying…" : retryLabel}</span>
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              className={styles.btnDismiss}
              onClick={onDismiss}
              aria-label={dismissLabel}
            >
              <X size={15} aria-hidden="true" />
              <span>{dismissLabel}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
