import { RouteLoadingStatus } from "@/components/finals/RouteStatus";

const threadPlaceholders = [0, 1, 2, 3, 4];

export default function ChatLoading() {
  return (
    <main
      className="chat-loading-shell"
      id="main-content"
      role="status"
      aria-busy="true"
      aria-label="Loading Study Chat"
    >
      <aside className="chat-loading-sidebar" aria-hidden="true">
        <span className="skeleton-block skeleton-line is-short" />
        <span className="skeleton-block is-raised skeleton-button" style={{ width: "100%" }} />
        {threadPlaceholders.map((item) => (
          <span key={item} className="skeleton-block skeleton-line" style={{ height: "2.1rem" }} />
        ))}
      </aside>
      <div className="chat-loading-main">
        <div className="chat-loading-thread">
          <RouteLoadingStatus label="Loading Study Chat…" />
          <span className="skeleton-block skeleton-line is-heading" aria-hidden="true" />
          <span className="skeleton-block is-raised skeleton-line" aria-hidden="true" />
          <span className="skeleton-block is-raised skeleton-line is-medium" aria-hidden="true" />
          <span className="skeleton-block is-raised skeleton-line is-short" aria-hidden="true" />
        </div>
        <div className="chat-loading-composer" aria-hidden="true" />
      </div>
    </main>
  );
}
