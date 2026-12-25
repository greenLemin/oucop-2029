const threadPlaceholders = [0, 1, 2, 3, 4];

export default function ChatLoading() {
  return (
    <main
      className="chat-loading-shell"
      id="main-content"
      aria-busy="true"
      aria-label="Loading Study Chat"
    >
      <span className="sr-only" role="status">
        Loading Study Chat…
      </span>
      <aside className="chat-loading-sidebar" aria-hidden="true">
        <span className="skeleton-block skeleton-line is-short" />
        <span
          className="skeleton-block is-raised skeleton-button"
          style={{ width: "100%" }}
        />
        {threadPlaceholders.map((item) => (
          <span
            key={item}
            className="skeleton-block skeleton-line"
            style={{ height: "2.1rem" }}
          />
        ))}
      </aside>
      <div className="chat-loading-main" aria-hidden="true">
        <div className="chat-loading-thread">
          <span className="skeleton-block skeleton-line is-heading" />
          <span className="skeleton-block is-raised skeleton-line" />
          <span className="skeleton-block is-raised skeleton-line is-medium" />
          <span className="skeleton-block is-raised skeleton-line is-short" />
        </div>
        <div className="chat-loading-composer" />
      </div>
    </main>
  );
}
