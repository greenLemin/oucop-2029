"use client";

import { lazy, Suspense, type ComponentProps } from "react";
import type { GuestPractice as GuestPracticeComponent } from "./GuestPractice";
import { CourseViewFallback } from "./CourseViewFallback";

const GuestPracticeLazy = lazy(() =>
  import("./GuestPractice").then((mod) => ({ default: mod.GuestPractice })),
);

export type LazyGuestPracticeProps = ComponentProps<typeof GuestPracticeComponent>;

export function LazyGuestPractice(props: LazyGuestPracticeProps) {
  const label = props.initialAttempt
    ? "Loading exam…"
    : props.initialSection === "review"
      ? "Loading review…"
      : "Loading practice…";
  return (
    <Suspense fallback={<CourseViewFallback label={label} />}>
      <GuestPracticeLazy {...props} />
    </Suspense>
  );
}
