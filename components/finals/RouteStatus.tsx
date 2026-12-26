"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";

export type RouteErrorAction = {
  label: string;
  href: string;
};

export type CourseErrorTab = "practice" | "review" | "tutor" | "ask" | "materials";

export function resolveCourseErrorTab(
  view: string | null | undefined,
  customOnly: boolean | undefined,
): CourseErrorTab {
  const tabs: readonly CourseErrorTab[] = customOnly
    ? ["practice", "review", "ask", "materials"]
    : ["practice", "review", "tutor", "materials"];
  const normalizedView =
    view === "ask" || view === "tutor"
      ? customOnly
        ? "ask"
        : "tutor"
      : view;
  return tabs.find((tab) => tab === normalizedView) ?? "practice";
}

export function useSessionSignedIn(): boolean | null {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    async function probeSession() {
      try {
        const response = await fetch("/api/session", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) return;
        const data: unknown = await response.json();
        if (
          active &&
          data !== null &&
          typeof data === "object" &&
          "signedIn" in data &&
          typeof (data as { signedIn?: unknown }).signedIn === "boolean"
        ) {
          setSignedIn((data as { signedIn: boolean }).signedIn);
        }
      } catch {
        // Stay in neutral auth state if /api/session is unreachable, aborted, or invalid JSON.
      }
    }

    void probeSession();

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  return signedIn;
}

export function RouteErrorCard({
  title,
  description,
  onRetry,
  alertMessage,
  headingLevel = 1,
  secondaryAction,
  className = "",
}: {
  title: string;
  description: string;
  onRetry?: () => void;
  alertMessage?: string;
  headingLevel?: 1 | 2;
  secondaryAction?: RouteErrorAction;
  className?: string;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const Heading = headingLevel === 2 ? "h2" : "h1";

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  function handleRetry() {
    if (onRetry) {
      onRetry();
      return;
    }
    window.location.reload();
  }

  return (
    <section
      className={"panel route-error-panel" + (className ? " " + className : "")}
      role="alert"
    >
      {alertMessage && (
        <div className="route-error-alert">
          <CircleAlert size={17} aria-hidden="true" className="route-error-alert-icon" />
          <p>{alertMessage}</p>
        </div>
      )}
      <div className="route-error-inner">
        <Heading ref={headingRef} tabIndex={-1} className="route-error-heading">
          {title}
        </Heading>
        <p className="route-error-body">{description}</p>
        <div className="route-error-actions">
          <button
            type="button"
            className="button primary route-error-action"
            onClick={handleRetry}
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
          <CircleAlert size={17} aria-hidden="true" className="auth-outage-icon" />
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
