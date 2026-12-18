import { SiteHeader } from "@/components/finals/Shell";
import { RouteLoadingStatus } from "@/components/finals/RouteStatus";

const placeholders = [0, 1, 2, 3, 4];

export default function Loading() {
  return (
    <>
      <SiteHeader library signedIn={false} />
      <main
        className="frame launcher"
        id="main-content"
        role="status"
        aria-busy="true"
        aria-label="Loading courses"
      >
        <RouteLoadingStatus label="Loading courses…" />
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
