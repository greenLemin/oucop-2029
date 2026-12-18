"use client";

import { useEffect } from "react";
import { AlertCircle, ArrowLeft, GraduationCap, RotateCcw } from "lucide-react";
import { AppearanceControl } from "@/components/finals/Appearance";

type RouteErrorSurfaceProps = {
  error: Error & { digest?: string };
  reset: () => void;
  heading: string;
  description: string;
  exitHref: string;
  exitLabel: string;
  variant?: "default" | "chat" | "source";
};

export function RouteErrorSurface({
  error,
  reset,
  heading,
  description,
  exitHref,
  exitLabel,
  variant = "default",
}: RouteErrorSurfaceProps) {
  useEffect(() => {
    console.error("Route error boundary triggered:", error);
  }, [error]);

  const card = (
    <section className="panel route-error-panel" role="alert">
      <div className="route-error-head">
        <span className="route-error-icon" aria-hidden="true">
          <AlertCircle size={18} />
        </span>
        <h1>{heading}</h1>
      </div>
      <p className="route-error-copy">{description}</p>
      <div className="button-row route-error-actions">
        <button type="button" className="button primary" onClick={() => reset()}>
          <RotateCcw size={15} aria-hidden="true" />
          Try again
        </button>
        <a className="button secondary" href={exitHref}>
          {exitLabel}
        </a>
      </div>
    </section>
  );

  if (variant === "source") {
    return (
      <main className="source-viewer" id="main-content">
        <div className="source-viewer-topbar">
          <a href="/chat" className="back-link">
            <ArrowLeft size={15} aria-hidden="true" />
            Back to Study Chat
          </a>
          <AppearanceControl />
        </div>
        {card}
      </main>
    );
  }

  return (
    <>
      <header className="site-header">
        <div className="frame masthead">
          <div className="masthead-left">
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
            <a href="/" className="wordmark" aria-label="P2 Finals Launcher home">
              <span className="mark">
                <GraduationCap size={18} aria-hidden="true" />
              </span>
              <span className="wordmark-full">P2 Finals</span>
              <span className="wordmark-short">P2 Finals</span>
            </a>
          </div>
          <div className="masthead-actions">
            <AppearanceControl />
          </div>
        </div>
      </header>
      <main
        className={variant === "chat" ? "frame route-status-frame" : "frame launcher"}
        id="main-content"
      >
        {card}
      </main>
    </>
  );
}
