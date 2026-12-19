"use client";

import { SiteHeader } from "@/components/finals/Shell";
import {
  RouteErrorCard,
  RouteErrorFrame,
} from "@/components/finals/RouteError";

export default function NotebooksError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <>
      <SiteHeader signedIn={false} returnTo="/notebooks" />
      <RouteErrorFrame className="notebook-directory">
        <RouteErrorCard
          title="Could not load Gemini Notebooks"
          description="A temporary issue interrupted the notebook directory. Try again or return to all courses."
          reset={reset}
        />
      </RouteErrorFrame>
    </>
  );
}
