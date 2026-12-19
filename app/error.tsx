"use client";

import { SiteHeader } from "@/components/finals/Shell";
import {
  RouteErrorCard,
  RouteErrorFrame,
} from "@/components/finals/RouteError";

export default function RootError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <>
      <SiteHeader library signedIn={false} />
      <RouteErrorFrame>
        <RouteErrorCard
          title="Could not load this page"
          description="A temporary connection issue interrupted P2 Finals Launcher. Your saved progress on this device is safe."
          reset={reset}
        />
      </RouteErrorFrame>
    </>
  );
}
