"use client";

import type { ReactNode } from "react";

export type RouteErrorAction = {
  label: string;
  href: string;
};

export function RouteErrorCard({
  title,
  description,
  reset,
  headingLevel = 1,
  secondaryAction,
  className = "",
}: {
  title: string;
  description: string;
  reset: () => void;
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
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
          <a className="button secondary route-error-action" href="/">
            All courses
          </a>
          {secondaryAction && (
            <a className="route-error-link" href={secondaryAction.href}>
              {secondaryAction.label}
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
