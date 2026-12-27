import { SiteHeader } from "@/components/finals/Shell";
import { RouteLoadingStatus } from "@/components/finals/RouteStatus";

const tabs = [0, 1, 2, 3];

export default function CourseLoading() {
  return (
    <>
      <SiteHeader signedIn={null} />
      <main
        className="frame course-page"
        id="main-content"
        aria-busy="true"
        aria-label="Loading course workspace"
      >
        <RouteLoadingStatus label="Loading course workspace…" />
        <div className="course-header-band skeleton-course-header-band" aria-hidden="true">
          <div className="course-heading">
            <span className="skeleton-block skeleton-course-glyph" />
            <div className="course-heading-copy skeleton-course-heading-copy">
              <span className="skeleton-block skeleton-course-title" />
              <span className="skeleton-block is-raised skeleton-course-code" />
            </div>
          </div>
          <div className="course-nav">
            {tabs.map((tab) => (
              <span key={tab} className="skeleton-course-tab-slot">
                <span className="skeleton-block is-raised skeleton-course-tab" />
              </span>
            ))}
          </div>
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
