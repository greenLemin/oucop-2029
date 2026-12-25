"use client";

import type { ReactNode } from "react";
import { AlertCircle } from "lucide-react";

export type RouteErrorAction = {
  label: string;
  href: string;
};

export function RouteErrorCard({
  title,
  description,
  reset,
  alertMessage,
  headingLevel = 1,
  secondaryAction,
  className = "",
}: {
  title: string;
  description: string;
  reset: () => void;
  alertMessage?: string;
  headingLevel?: 1 | 2;
  secondaryAction?: RouteErrorAction;
  className?: string;
}) {
  const Heading = headingLevel === 2 ? "h2" : "h1";
  return (
    <section
      className={"panel route-error-panel" + (className ? " " + className : "")}
      role="alert"
    >
      {alertMessage && (
        <div className="route-error-alert">
          <AlertCircle size={17} aria-hidden="true" className="route-error-alert-icon" />
          <p>{alertMessage}</p>
        </div>
      )}
      <div className="route-error-inner">
        <Heading className="route-error-heading">{title}</Heading>
        <p className="route-error-body">{description}</p>
        <div className="route-error-actions">
          <button
            type="button"
            className="button primary route-error-action"
            onClick={reset}
          >
            Try again
          </button>
          {secondaryAction ? (
            <>
              <a className="button secondary route-error-action" href={secondaryAction.href}>
                {secondaryAction.label}
              </a>
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
              <a className="route-error-link" href="/">
                All courses
              </a>
            </>
          ) : (
            /* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */
            <a className="button secondary route-error-action" href="/">
              All courses
            </a>
          )}
        </div>
      </div>
    </section>
  );
}

export function RouteErrorFrame({
  children,
  className = "launcher",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <main className={"frame " + className} id="main-content">
      {children}
    </main>
  );
}

export function RouteLoadingStatus({
  label,
  className = "",
}: {
  label: string;
  className?: string;
}) {
  return (
    <p
      className={"route-loading-status" + (className ? " " + className : "")}
      role="status"
      aria-live="polite"
    >
      {label}
    </p>
  );
}

export function AuthOutageNotice({
  message = "Account verification is temporarily unavailable. You can retry now or continue with local practice.",
  className = "",
}: {
  message?: string;
  className?: string;
}) {
  return (
    <div
      className={"notice error auth-outage-notice" + (className ? " " + className : "")}
      role="alert"
    >
      <div className="notice-layout">
        <span className="auth-outage-copy">
          <AlertCircle size={17} aria-hidden="true" className="auth-outage-icon" />
          <span>{message}</span>
        </span>
        <div className="notice-actions">
          <button
            type="button"
            className="inline-action"
            onClick={() => window.location.reload()}
          >
            Try again
          </button>
        </div>
      </div>
    </div>
  );
}
