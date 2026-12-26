"use client";

import { SiteHeader } from "@/components/finals/Shell";
import {
  RouteErrorCard,
  RouteErrorFrame,
  useSessionSignedIn,
} from "@/components/finals/RouteStatus";

export default function ChatError() {
  const signedIn = useSessionSignedIn();

  return (
    <>
      <SiteHeader signedIn={signedIn} returnTo="/chat" />
      <RouteErrorFrame>
        <RouteErrorCard
          title="Could not load Study Chat"
          description="A temporary connection issue interrupted Study Chat. Try again or return to your courses."
          secondaryAction={{ label: "Back to Study Chat", href: "/chat" }}
        />
      </RouteErrorFrame>
    </>
  );
}
