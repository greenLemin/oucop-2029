"use client";

import { RouteErrorSurface } from "@/components/finals/RouteErrorSurface";

export default function SettingsError({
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
      heading="Unable to load owner settings"
      description="This settings view could not finish loading right now. Try again, or return to all courses."
      exitHref="/"
      exitLabel="All courses"
    />
  );
}
