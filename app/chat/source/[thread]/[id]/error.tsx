"use client";

import { RouteErrorSurface } from "@/components/finals/RouteErrorSurface";

export default function SourceError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <RouteErrorSurface
      error={error}
      reset={reset}
      heading="Unable to load source excerpt"
      description="This private source excerpt could not be loaded right now. Try again, or return to Study Chat."
      exitHref="/chat"
      exitLabel="Back to Study Chat"
      variant="source"
    />
  );
}
