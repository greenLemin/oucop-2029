"use client";

import { RouteErrorSurface } from "@/components/finals/RouteErrorSurface";

export default function CourseError({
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
      heading="Unable to load this course"
      description="This course workspace could not finish loading right now. Try again, or return to all courses."
      exitHref="/"
      exitLabel="All courses"
    />
  );
}
