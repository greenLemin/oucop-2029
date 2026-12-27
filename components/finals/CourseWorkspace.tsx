"use client";

import { resolveCourseWorkspaceKind } from "@/lib/finals/course-navigation";
import type { CoursePracticeCapabilities } from "@/lib/finals/practice-capabilities";
import type { VersionActivity, AttemptSummary, DocumentSummary, Objective, PracticeFormat } from "@/lib/finals/types";
import { Exam } from "./Exam";
import { Practice, Review } from "./Practice";
import { Materials } from "./Materials";

type Props = {
  customOnly?: boolean;
  course: string;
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

export function CourseWorkspace({ customOnly, course, format, view, documents, objectives, versions, versionActivity, open, expired, activityUnavailable, capabilities, attempt, question }: Props) {
  const kind = resolveCourseWorkspaceKind(view, attempt);
  if (kind === "materials") return <Materials course={course} documents={documents} />;
  if (kind === "exam" && attempt) {
    return (
      <Exam
        customOnly={customOnly}
        course={course}
        id={attempt}
        initialQuestion={question}
        formulaPages={format.formulaPages}
        pointsPerQuestion={format.pointsPerQuestion}
        hasCatalogDrills={capabilities.hasCatalogDrills}
      />
    );
  }
  if (kind === "review") return <Review customOnly={customOnly} hasPreset={capabilities.hasPremade} hasDrills={capabilities.hasDrills} course={course} objectives={objectives} />;
  return <Practice customOnly={customOnly} documents={documents} course={course} objectives={objectives} versions={versions} versionActivity={versionActivity} open={open} expired={expired}
      activityUnavailable={activityUnavailable} capabilities={capabilities} format={format} />;
}
