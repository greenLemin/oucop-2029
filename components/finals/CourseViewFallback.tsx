"use client";

import { RouteLoadingStatus } from "./RouteStatus";

export function CourseViewFallback({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="workspace" aria-busy="true">
      <section className="panel skeleton-panel">
        <RouteLoadingStatus label={label} />
        <span className="skeleton-block skeleton-line is-heading" aria-hidden="true" />
        <span className="skeleton-block is-raised skeleton-line is-medium" aria-hidden="true" />
        <span className="skeleton-block is-raised skeleton-line is-short" aria-hidden="true" />
        <span className="skeleton-block skeleton-button" aria-hidden="true" />
      </section>
    </div>
  );
}
