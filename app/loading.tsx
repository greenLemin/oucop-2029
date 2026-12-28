import { SiteHeader } from "@/components/finals/Shell";
import { RouteLoadingStatus } from "@/components/finals/RouteStatus";

const placeholders = [0, 1, 2, 3, 4];

export default function Loading() {
  return (
    <>
      <SiteHeader library signedIn={null} />
      <main
        className="frame launcher"
        id="main-content"
        aria-busy="true"
        aria-label="Loading courses"
      >
        <RouteLoadingStatus label="Loading courses…" />
        <section className="today-study" aria-hidden="true">
          <div className="today-study-copy">
            <span className="skeleton-block skeleton-today-label" />
            <div className="today-study-headline-row">
              <span className="skeleton-block skeleton-today-title" />
              <span className="skeleton-block is-raised skeleton-today-meta" />
            </div>
          </div>
          <span className="skeleton-block skeleton-today-action" />
        </section>
        <div className="shelf-heading" aria-hidden="true">
          <span className="skeleton-block skeleton-shelf-title" />
          <span className="skeleton-block skeleton-shelf-action" />
        </div>
        <div className="book-shelf" aria-hidden="true">
          {placeholders.map((item) => (
            <div key={item} className="skeleton-book-entry">
              <span className="skeleton-block skeleton-book-cover" />
              <span className="skeleton-block is-raised skeleton-book-meta" />
            </div>
          ))}
        </div>
      </main>
    </>
  );
}
