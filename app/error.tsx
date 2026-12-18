"use client";

import { RouteErrorSurface } from "@/components/finals/RouteErrorSurface";

export default function RootError({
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
      heading="Unable to load P2 Finals Launcher"
      description="The course launcher could not finish loading right now. Your saved progress is intact. Try again, or reload the course list."
      exitHref="/"
      exitLabel="All courses"
    />
  );
}