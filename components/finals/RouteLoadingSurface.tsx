import { ArrowLeft, GraduationCap } from "lucide-react";

type RouteLoadingSurfaceProps = {
  message: string;
  variant?: "default" | "chat" | "source";
};

export function RouteLoadingSurface({
  message,
  variant = "default",
}: RouteLoadingSurfaceProps) {
  if (variant === "source") {
    return (
      <main className="source-viewer" id="main-content">
        <div className="source-viewer-topbar">
          <a href="/chat" className="back-link">
            <ArrowLeft size={15} aria-hidden="true" />
            Back to Study Chat
          </a>
        </div>
        <p className="route-loading-status" role="status" aria-live="polite">
          {message}
        </p>
      </main>
    );
  }

  if (variant === "chat") {
    return (
      <main className="frame route-status-frame" id="main-content">
        <p className="route-loading-status" role="status" aria-live="polite">
          {message}
        </p>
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
        </div>
      </header>
      <main className="frame launcher" id="main-content">
        <p className="route-loading-status" role="status" aria-live="polite">
          {message}
        </p>
      </main>
    </>
  );
}
