"use client";

import type { VersionActivity, AttemptSummary, DocumentSummary, Objective, PracticeFormat } from "@/lib/finals/types";
import { getPracticeCapabilities, type PracticeTool, type UnavailablePracticeTool } from "@/lib/finals/practice-tools";
import { Exam } from "./Exam";
import { Practice, Review } from "./Practice";
import { Materials } from "./Materials";

type Props = {
  customOnly?: boolean;
  course: string;
  format: PracticeFormat;
  view: "practice" | "review" | "tutor" | "materials" | "ask";
  documents: DocumentSummary[];
  objectives: Objective[];
  versions: string[];
  versionActivity: VersionActivity[];
  open: AttemptSummary | null;
  expired: AttemptSummary | null;
  activityUnavailable: boolean;
  calculationTopics: string[];
  attempt?: string;
  question?: string;
  practiceTool?: PracticeTool;
  requestedUnavailableTool?: UnavailablePracticeTool;
};

export function CourseWorkspace({ customOnly, course, format, view, documents, objectives, versions, versionActivity, open, expired, activityUnavailable, calculationTopics, attempt, question, practiceTool, requestedUnavailableTool }: Props) {
  if (view === "materials") return <Materials course={course} documents={documents} />;
  const { hasPremade, hasDrills } = getPracticeCapabilities({ versions, calculationTopics });
  if (view === "review") return <Review customOnly={customOnly} hasPreset={hasPremade} hasDrills={hasDrills} course={course} objectives={objectives} />;
  return attempt
    ? <Exam customOnly={customOnly} course={course} id={attempt} initialQuestion={question} formulaPages={format.formulaPages} pointsPerQuestion={format.pointsPerQuestion} hasDrills={hasDrills} />
    : <Practice customOnly={customOnly} documents={documents} course={course} objectives={objectives} versions={versions} versionActivity={versionActivity} open={open} expired={expired}
      activityUnavailable={activityUnavailable} calculationTopics={calculationTopics} format={format} initialTool={practiceTool} requestedUnavailableTool={requestedUnavailableTool} />;
}
