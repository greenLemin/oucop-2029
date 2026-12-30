"use client";

import { lazy, Suspense } from "react";
import { resolveCourseWorkspaceKind } from "@/lib/finals/course-navigation";
import type { CoursePracticeCapabilities } from "@/lib/finals/practice-capabilities";
import type { VersionActivity, AttemptSummary, DocumentSummary, Objective, PracticeFormat } from "@/lib/finals/types";
import { CourseViewFallback } from "./CourseViewFallback";

const LazyExam = lazy(() => import("./Exam").then((mod) => ({ default: mod.Exam })));
const LazyPractice = lazy(() => import("./Practice").then((mod) => ({ default: mod.Practice })));
const LazyReview = lazy(() => import("./Review").then((mod) => ({ default: mod.Review })));
const LazyMaterials = lazy(() => import("./Materials").then((mod) => ({ default: mod.Materials })));

type Props = {
  customOnly?: boolean;
  course: string;
  ownerScope?: string;
  format: PracticeFormat;
  view: "practice" | "review" | "materials";
  documents: DocumentSummary[];
  objectives: Objective[];
  versions: string[];
  versionActivity: VersionActivity[];
  open: AttemptSummary | null;
  expired: AttemptSummary | null;
  activityUnavailable: boolean;
  capabilities: CoursePracticeCapabilities;
  attempt?: string;
  question?: string;
};

export function CourseWorkspace({ customOnly, course, ownerScope, format, view, documents, objectives, versions, versionActivity, open, expired, activityUnavailable, capabilities, attempt, question }: Props) {
  const kind = resolveCourseWorkspaceKind(view, attempt);
  if (kind === "materials") {
    return (
      <Suspense fallback={<CourseViewFallback label="Loading materials…" />}>
        <LazyMaterials course={course} documents={documents} />
      </Suspense>
    );
  }
  if (kind === "exam" && attempt) {
    return (
      <Suspense fallback={<CourseViewFallback label="Loading exam…" />}>
        <LazyExam
          customOnly={customOnly}
          course={course}
          ownerScope={ownerScope}
          id={attempt}
          initialQuestion={question}
          formulaPages={format.formulaPages}
          pointsPerQuestion={format.pointsPerQuestion}
          hasCatalogDrills={capabilities.hasCatalogDrills}
          hasDrills={capabilities.hasDrills}
          hasPremade={capabilities.hasPremade}
          drillableObjectiveIds={capabilities.drillableObjectiveIds}
        />
      </Suspense>
    );
  }
  if (kind === "review") {
    return (
      <Suspense fallback={<CourseViewFallback label="Loading review…" />}>
        <LazyReview customOnly={customOnly} hasPreset={capabilities.hasPremade} hasDrills={capabilities.hasDrills} course={course} objectives={objectives} documents={documents} />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<CourseViewFallback label="Loading practice…" />}>
      <LazyPractice customOnly={customOnly} documents={documents} course={course} objectives={objectives} versions={versions} versionActivity={versionActivity} open={open} expired={expired}
        activityUnavailable={activityUnavailable} capabilities={capabilities} format={format} />
    </Suspense>
  );
}
