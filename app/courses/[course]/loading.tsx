import { SiteHeader } from "@/components/finals/Shell";
import { RouteLoadingStatus } from "@/components/finals/RouteStatus";

const tabs = [0, 1, 2, 3];

export default function CourseLoading() {
  return (
    <>
      <SiteHeader signedIn={false} />
      <main
        className="frame course-page"
        id="main-content"
        role="status"
        aria-busy="true"
        aria-label="Loading course workspace"
      >
        <RouteLoadingStatus label="Loading course workspace…" />
        <div className="skeleton-course-header" aria-hidden="true">
          <span className="skeleton-block skeleton-course-glyph" />
          <span className="skeleton-block skeleton-course-title" />
          <span className="skeleton-block is-raised skeleton-course-code" />
        </div>
        <div className="skeleton-course-nav" aria-hidden="true">
          {tabs.map((tab) => (
            <span key={tab} className="skeleton-block is-raised skeleton-course-tab" />
          ))}
        </div>
        <section className="panel skeleton-panel" aria-hidden="true">
          <span className="skeleton-block skeleton-line is-heading" />
          <span className="skeleton-block is-raised skeleton-line is-medium" />
          <span className="skeleton-block is-raised skeleton-line is-short" />
          <span className="skeleton-block skeleton-button" />
        </section>
      </main>
    </>
  );
}
