const notebookRows = [0, 1, 2, 3, 4];

export default function NotebooksLoading() {
  return (
    <main
      id="main-content"
      className="frame notebook-directory"
      aria-busy="true"
      aria-label="Loading Gemini Notebooks"
    >
      <span className="sr-only" role="status">
        Loading Gemini Notebooks…
      </span>
      <span
        className="skeleton-block is-raised skeleton-line"
        style={{ width: "5.5rem", height: "1.1rem" }}
        aria-hidden="true"
      />
      <span
        className="skeleton-block skeleton-line is-heading"
        style={{ marginTop: "2rem" }}
        aria-hidden="true"
      />
      <span
        className="skeleton-block is-raised skeleton-line is-medium"
        style={{ marginTop: ".65rem" }}
        aria-hidden="true"
      />
      <div
        className="book-list"
        style={{ marginTop: "2rem" }}
        aria-hidden="true"
      >
        {notebookRows.map((row) => (
          <div key={row} className="skeleton-notebook-row">
            <span
              className="skeleton-block skeleton-course-glyph"
              style={{ width: "2rem", height: "2.75rem" }}
            />
            <span className="skeleton-block is-raised skeleton-line is-medium" />
          </div>
        ))}
      </div>
    </main>
  );
}
