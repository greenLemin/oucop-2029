"use client";

import { SiteHeader } from "@/components/finals/Shell";
import {
  RouteErrorCard,
  RouteErrorFrame,
  useSessionSignedIn,
} from "@/components/finals/RouteStatus";

export default function RootError() {
  const signedIn = useSessionSignedIn();

  return (
    <>
      <SiteHeader library signedIn={signedIn} />
      <RouteErrorFrame>
        <RouteErrorCard
          title="Could not load this page"
          description="A temporary connection issue interrupted P2 Finals Launcher. Your saved study progress is safe."
        />
      </RouteErrorFrame>
    </>
  );
}
