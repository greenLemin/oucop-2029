"use client";

export function CourseViewFallback({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="workspace" aria-busy="true">
      <section className="panel" style={{ minHeight: "16rem" }}>
        <p className="muted" role="status">{label}</p>
      </section>
    </div>
  );
}
