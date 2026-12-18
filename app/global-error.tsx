"use client";

import { useEffect } from "react";
import { themeBootstrap } from "@/components/finals/theme-preference";

const globalErrorStyles = `
:root {
  color-scheme: light dark;
  --paper: light-dark(#F8F9F7, #141517);
  --surface: light-dark(#FFFFFF, #1D1E21);
  --ink: light-dark(#1C302F, #F1F2F5);
  --muted: light-dark(#596664, #B2B6C0);
  --line: light-dark(#DFE5E1, #33353B);
  --line-strong: light-dark(#C5D0CA, #50545D);
  --primary: light-dark(#235B56, #506591);
  --primary-hover: light-dark(#174844, #5A709C);
  --on-primary: #FFFFFF;
  --primary-ink: light-dark(#215A55, #B7CBF4);
  --primary-tint: light-dark(#E8F3EF, #28344B);
  --primary-line: light-dark(#477D72, #8CA9E2);
  --focus: light-dark(#235B56, #8CA9E2);
  --danger: light-dark(#C1293E, #FF8FA0);
  --danger-bg: light-dark(#FDECEF, #3A1B22);
  --shadow-card: 0 2px 5px rgb(23 49 40 / 3%);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --shadow-card: 0 2px 5px rgb(0 0 0 / 10%);
  }
}
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] {
  color-scheme: dark;
  --shadow-card: 0 2px 5px rgb(0 0 0 / 10%);
}
@supports not (color: light-dark(#000, #fff)) {
  :root {
    --paper: #F8F9F7;
    --surface: #FFFFFF;
    --ink: #1C302F;
    --muted: #596664;
    --line: #DFE5E1;
    --line-strong: #C5D0CA;
    --primary: #235B56;
    --primary-hover: #174844;
    --on-primary: #FFFFFF;
    --primary-ink: #215A55;
    --primary-tint: #E8F3EF;
    --primary-line: #477D72;
    --focus: #235B56;
    --danger: #C1293E;
    --danger-bg: #FDECEF;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --paper: #141517;
      --surface: #1D1E21;
      --ink: #F1F2F5;
      --muted: #B2B6C0;
      --line: #33353B;
      --line-strong: #50545D;
      --primary: #506591;
      --primary-hover: #5A709C;
      --on-primary: #FFFFFF;
      --primary-ink: #B7CBF4;
      --primary-tint: #28344B;
      --primary-line: #8CA9E2;
      --focus: #8CA9E2;
      --danger: #FF8FA0;
      --danger-bg: #3A1B22;
    }
  }
  :root[data-theme="dark"] {
    --paper: #141517;
    --surface: #1D1E21;
    --ink: #F1F2F5;
    --muted: #B2B6C0;
    --line: #33353B;
    --line-strong: #50545D;
    --primary: #506591;
    --primary-hover: #5A709C;
    --on-primary: #FFFFFF;
    --primary-ink: #B7CBF4;
    --primary-tint: #28344B;
    --primary-line: #8CA9E2;
    --focus: #8CA9E2;
    --danger: #FF8FA0;
    --danger-bg: #3A1B22;
  }
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  min-height: 100vh;
  background: var(--paper);
  color: var(--ink);
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  line-height: 1.55;
}
.global-error-shell {
  max-width: 68rem;
  margin: 0 auto;
  padding: clamp(2rem, 6vw, 4rem) clamp(1rem, 4vw, 2rem);
}
.global-error-card {
  max-width: 34rem;
  margin: 0 auto;
  padding: clamp(1rem, 2.2vw, 1.5rem);
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--shadow-card);
}
.global-error-eyeline {
  display: inline-block;
  padding: 0.2rem 0.6rem;
  border-radius: 9999px;
  background: var(--danger-bg);
  color: var(--danger);
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.2;
}
.global-error-card h1 {
  margin: 0.75rem 0 0;
  font-size: 1.25rem;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: -0.015em;
}
.global-error-card p {
  margin: 0.6rem 0 0;
  color: var(--muted);
  font-size: 0.9375rem;
}
.global-error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem 0.85rem;
  margin-top: 1.25rem;
}
.global-error-button {
  min-height: 44px;
  padding: 0.5rem 1rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  border: 1px solid transparent;
  font: inherit;
  font-size: 0.875rem;
  font-weight: 600;
  line-height: 1.2;
  text-decoration: none;
  cursor: pointer;
}
.global-error-button:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
.global-error-button.primary {
  background: var(--primary);
  border-color: var(--primary);
  color: var(--on-primary);
}
.global-error-button.primary:hover {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
}
.global-error-button.secondary {
  background: var(--surface);
  border-color: var(--line-strong);
  color: var(--ink);
}
.global-error-button.secondary:hover {
  background: var(--primary-tint);
  border-color: var(--primary-line);
  color: var(--primary-ink);
}
`;

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("Global error boundary triggered:", error);
  }, [error]);

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta name="color-scheme" content="light dark" suppressHydrationWarning />
        <title>Unable to load page · P2 Finals Launcher</title>
        <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
        <style dangerouslySetInnerHTML={{ __html: globalErrorStyles }} />
      </head>
      <body>
        <main className="global-error-shell" id="main-content">
          <section className="global-error-card" role="alert">
            <span className="global-error-eyeline">P2 Finals Launcher</span>
            <h1>Something interrupted this page</h1>
            <p>
              The application encountered an unexpected error and could not finish rendering. Try again, or return to the course list.
            </p>
            <div className="global-error-actions">
              <button
                type="button"
                className="global-error-button primary"
                onClick={() => reset()}
              >
                Try again
              </button>
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
              <a className="global-error-button secondary" href="/">
                All courses
              </a>
            </div>
          </section>
        </main>
      </body>
    </html>
  );
}
