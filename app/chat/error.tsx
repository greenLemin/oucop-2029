"use client";

import { SiteHeader } from "@/components/finals/Shell";
import {
  RouteErrorCard,
  RouteErrorFrame,
} from "@/components/finals/RouteError";

export default function ChatError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <>
      <SiteHeader signedIn={false} returnTo="/chat" />
      <RouteErrorFrame>
        <RouteErrorCard
          title="Could not load Study Chat"
          description="A temporary connection issue interrupted Study Chat. Try again or return to your courses."
          reset={reset}
          secondaryAction={{ label: "Back to Study Chat", href: "/chat" }}
        />
      </RouteErrorFrame>
    </>
  );
}
