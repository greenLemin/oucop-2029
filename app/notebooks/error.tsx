"use client";

import { SiteHeader } from "@/components/finals/Shell";
import {
  RouteErrorCard,
  RouteErrorFrame,
  useSessionSignedIn,
} from "@/components/finals/RouteStatus";

export default function NotebooksError() {
  const signedIn = useSessionSignedIn();

  return (
    <>
      <SiteHeader signedIn={signedIn} returnTo="/notebooks" />
      <RouteErrorFrame className="notebook-directory">
        <RouteErrorCard
          title="Could not load Gemini Notebooks"
          description="A temporary issue interrupted the notebook directory. Try again or return to all courses."
        />
      </RouteErrorFrame>
    </>
  );
}
