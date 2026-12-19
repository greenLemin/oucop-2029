"use client";

import { GraduationCap } from "lucide-react";
import {
  RouteErrorCard,
  RouteErrorFrame,
} from "@/components/finals/RouteError";
import { themeBootstrap } from "@/components/finals/theme-preference";
import "./globals.css";

export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta
          name="color-scheme"
          content="light dark"
          suppressHydrationWarning
        />
        <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
      </head>
      <body>
        <header className="site-header">
          <div className="frame masthead">
            <div className="masthead-left">
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Vinext deployment uses document navigation. */}
              <a
                href="/"
                className="wordmark"
                aria-label="P2 Finals Launcher home"
              >
                <span className="mark">
                  <GraduationCap size={18} aria-hidden="true" />
                </span>
                <span className="wordmark-full">P2 Finals</span>
              </a>
            </div>
          </div>
        </header>
        <RouteErrorFrame>
          <RouteErrorCard
            title="Something interrupted this page"
            description="A temporary server or connection issue prevented P2 Finals Launcher from loading. Try again or return to all courses."
            reset={reset}
          />
        </RouteErrorFrame>
      </body>
    </html>
  );
}
