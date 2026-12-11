"use client";

import type { AttemptSummary, DocumentSummary, Objective, PracticeFormat } from "@/lib/finals/types";
import { Exam } from "./Exam";
import { Practice, Review } from "./Practice";
import { Materials } from "./Materials";
import { Tutor } from "./Tutor";
import type { PracticeTool } from "./Shared";

type Props = {
  customOnly?: boolean;
  ownerAsk?: boolean;
  course: string;
  title: string;
  format: PracticeFormat;
  view: "practice" | "review" | "tutor" | "materials" | "ask";
  documents: DocumentSummary[];
  objectives: Objective[];
  versions: string[];
  open: AttemptSummary | null;
  expired: AttemptSummary | null;
  activityUnavailable: boolean;
  calculationTopics: string[];
  attempt?: string;
  question?: string;
  focus?: string;
  practiceTool?: PracticeTool;
};

export function CourseWorkspace({ ownerAsk, customOnly, course, title, format, view, documents, objectives, versions, open, expired, activityUnavailable, calculationTopics, attempt, question, focus, practiceTool }: Props) {
  if (view === "materials") return <Materials course={course} documents={documents} />;
  if (view === "ask") return <Tutor ownerAsk={ownerAsk} key={course} course={course} title={title} objectives={objectives} focus={focus}
    initialAttempt={attempt} question={question} releasedDocuments={documents} />;
  if (view === "tutor") return <Tutor ownerAsk={ownerAsk} key={course} course={course} title={title} objectives={objectives} initialAttempt={attempt} question={question} focus={focus} />;
  if (view === "review") return <Review customOnly={customOnly} hasPreset={versions.length > 0} course={course} objectives={objectives} />;
  return attempt
    ? <Exam customOnly={customOnly} course={course} id={attempt} initialQuestion={question} formulaPages={format.formulaPages} pointsPerQuestion={format.pointsPerQuestion} />
    : <Practice customOnly={customOnly} documents={documents} course={course} objectives={objectives} versions={versions} open={open} expired={expired}
      activityUnavailable={activityUnavailable} calculationTopics={calculationTopics} format={format} initialTool={practiceTool} />;
}
