"use client";

import type { ReactNode } from "react";
import { Notice } from "./Shared";

export function ExamBuilderLoadGate({
  ready,
  loading,
  loadingMessage,
  loadError,
  unavailableMessage,
  retryLabel = "Retry",
  showRetryWhenUnavailable = false,
  onRetry,
  onPremade,
  hybridNotice = false,
  children,
}: {
  ready: boolean;
  loading: boolean;
  loadingMessage: string;
  loadError?: string;
  unavailableMessage: string;
  retryLabel?: string;
  showRetryWhenUnavailable?: boolean;
  onRetry?: () => void;
  onPremade?: () => void;
  hybridNotice?: boolean;
  children: ReactNode;
}) {
  if (!ready) {
    if (loading && !loadError) {
      return <Notice>{loadingMessage}</Notice>;
    }

    if (loadError) {
      return (
        <Notice error>
          <p>{loadError}</p>
          {(onRetry || onPremade) && (
            <div className="notice-actions">
              {onRetry && (
                <button type="button" className="button secondary small" onClick={onRetry}>
                  {retryLabel}
                </button>
              )}
              {onPremade && (
                <button type="button" className="button secondary small" onClick={onPremade}>
                  Open premade exams
                </button>
              )}
            </div>
          )}
        </Notice>
      );
    }

    return (
      <Notice>
        <p>{unavailableMessage}</p>
        {((showRetryWhenUnavailable && onRetry) || onPremade) && (
          <div className="notice-actions">
            {showRetryWhenUnavailable && onRetry && (
              <button type="button" className="button secondary small" onClick={onRetry}>
                {retryLabel}
              </button>
            )}
            {onPremade && (
              <button type="button" className="button secondary small" onClick={onPremade}>
                Open premade exams
              </button>
            )}
          </div>
        )}
      </Notice>
    );
  }

  return (
    <>
      {loadError && (
        <Notice error>
          <p>{loadError}</p>
          {onRetry && (
            <div className="notice-actions">
              <button type="button" className="button secondary small" onClick={onRetry}>
                {retryLabel}
              </button>
            </div>
          )}
        </Notice>
      )}
      {hybridNotice && (
        <Notice>
          Some course materials are unavailable. New exams use verified course sources only and may pause if evidence is missing. You can continue saved work.
        </Notice>
      )}
      {children}
    </>
  );
}
