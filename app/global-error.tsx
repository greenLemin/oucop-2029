"use client";

import { useEffect } from "react";
import "./globals.css";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="en">
      <body>
        <main
          className="frame launcher"
          id="main-content"
          style={{ padding: "2rem 1rem" }}
        >
          <section
            className="panel"
            role="alert"
            style={{ maxWidth: "34rem", marginInline: "auto", marginTop: "2rem" }}
          >
            <h1>Something went wrong</h1>
            <p className="muted" style={{ marginTop: ".6rem" }}>
              P2 Finals Launcher ran into an unexpected error. Your saved progress is intact.
            </p>
            <div className="button-row" style={{ marginTop: "1.25rem" }}>
              <button className="button primary" type="button" onClick={() => reset()}>
                Try again
              </button>
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
              <a className="button secondary" href="/">
                All courses
              </a>
            </div>
          </section>
        </main>
      </body>
    </html>
  );
}
