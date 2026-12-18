"use client";

import { Check, LoaderCircle } from "lucide-react";
import type {
  BuildStage,
  CustomSettings,
  CustomStatus,
  ProviderProgress,
  ReadingProgress,
} from "@/lib/finals/custom-types";

export type BuildProgressData = {
  title: string;
  status: CustomStatus;
  stage?: BuildStage;
  readingProgress?: ReadingProgress;
  pendingCount?: number;
  activeLabel?: string;
  readyCount: number;
  multipleChoiceReady?: number;
  calculationsReady?: number;
  settings: Pick<CustomSettings, "total" | "multipleChoice" | "calculations">;
  providerProgress?: ProviderProgress;
};

const providerStageLabel: Record<string, string> = {
  "course-proposal": "Drafting questions from course slides",
  "knowledge-proposal": "Drafting general knowledge questions",
  "course-verification": "Checking questions against course evidence",
  "knowledge-verification": "Verifying answers",
};

export function friendlyProgress(progress?: ProviderProgress): string {
  if (!progress || progress.attempts <= 0) return "";
  const stage = providerStageLabel[progress.stage] ?? "Writing questions";
  const attemptText = progress.limit > 0
    ? `attempt ${progress.attempts} of ${progress.limit}`
    : `attempt ${progress.attempts}`;
  return `${stage} — retrying automatically (${attemptText}). Saved questions remain intact.`;
}

function sectionNumber(progress: ReadingProgress): number {
  return Math.min(progress.sectionsRead + 1, progress.totalSections);
}

export function buildBannerActivity(build: BuildProgressData, running: boolean): string {
  if (build.status === "ready") return "Ready to start.";
  if (build.status === "paused") return running ? "Paused briefly — retrying automatically." : "Draft saved.";
  const stage: BuildStage = build.stage ?? "drafting";
  if (stage === "reading" && build.readingProgress) {
    return `Reading section ${sectionNumber(build.readingProgress)} of ${build.readingProgress.totalSections}`;
  }
  if (stage === "reading") return "Reading course materials";
  if (stage === "verifying") {
    const pending = build.pendingCount ?? 0;
    return pending > 0
      ? `Verifying ${pending} pending ${pending === 1 ? "draft" : "drafts"}`
      : "Verifying questions against course evidence";
  }
  return running ? "Drafting questions from course materials" : "Draft saved.";
}

const stageIndex: Record<BuildStage, number> = {
  reading: 0,
  drafting: 1,
  verifying: 2,
  ready: 3,
};

export function ExamBuildProgress({
  build,
  running,
}: {
  build: BuildProgressData;
  running: boolean;
}) {
  const stage: BuildStage = build.stage ?? (build.status === "ready" ? "ready" : "drafting");
  const activeStep = stageIndex[stage];
  const pendingCount = build.pendingCount ?? 0;
  const total = Math.max(1, build.settings.total);
  const pct = Math.min(100, Math.round((build.readyCount / total) * 100));
  const calculationsReady = build.calculationsReady ?? 0;
  const multipleChoiceReady = build.multipleChoiceReady ?? Math.max(0, build.readyCount - calculationsReady);
  const retryText = build.status === "building" ? friendlyProgress(build.providerProgress) : "";
  const isActivelySpinning = running && build.status === "building";

  const steps: { key: BuildStage; label: string; detail?: string }[] = [
    {
      key: "reading",
      label: "Read materials",
      detail: build.readingProgress
        ? `${build.readingProgress.sectionsRead} of ${build.readingProgress.totalSections} sections`
        : undefined,
    },
    {
      key: "drafting",
      label: "Draft questions",
      detail: pendingCount > 0
        ? `${pendingCount} pending ${pendingCount === 1 ? "draft" : "drafts"}`
        : undefined,
    },
    {
      key: "verifying",
      label: "Verify evidence",
      detail: stage === "verifying" && pendingCount > 0
        ? `${pendingCount} in review`
        : undefined,
    },
    {
      key: "ready",
      label: "Ready",
      detail: stage === "ready" ? `${build.readyCount} ready` : undefined,
    },
  ];

  let activityLine = "";
  if (stage === "reading" && build.readingProgress) {
    activityLine = `Reading section ${sectionNumber(build.readingProgress)} of ${build.readingProgress.totalSections}`;
  } else if (build.activeLabel) {
    activityLine = `Working on: ${build.activeLabel}`;
  } else if (stage === "verifying" && pendingCount > 0) {
    activityLine = `Verifying ${pendingCount} pending ${pendingCount === 1 ? "draft" : "drafts"}`;
  } else if (stage === "drafting" && pendingCount > 0) {
    activityLine = `${pendingCount} pending ${pendingCount === 1 ? "draft" : "drafts"}`;
  } else if (stage === "reading") {
    activityLine = "Reading course materials";
  } else if (stage === "verifying") {
    activityLine = "Verifying evidence";
  } else if (stage === "drafting") {
    activityLine = "Drafting questions";
  } else {
    activityLine = "Ready";
  }

  return (
    <div className="build-pipeline">
      <ol className="build-stepper" aria-label="Exam build pipeline">
        {steps.map((step, index) => {
          const state = stage === "ready" || index < activeStep
            ? "completed"
            : index === activeStep
              ? "active"
              : "upcoming";
          return (
            <li
              key={step.key}
              className={`build-step is-${state}`}
              aria-current={state === "active" ? "step" : undefined}
            >
              <div className="build-step-track">
                <span className="build-step-node" aria-hidden="true">
                  {state === "completed" ? (
                    <Check size={13} strokeWidth={2.5} />
                  ) : state === "active" ? (
                    <LoaderCircle
                      size={14}
                      className={isActivelySpinning ? "ai-spinner" : "ai-spinner is-paused"}
                    />
                  ) : (
                    <span className="build-step-dot" />
                  )}
                </span>
                {index < steps.length - 1 && (
                  <span
                    className={"build-step-line" + (state === "completed" ? " is-complete" : "")}
                    aria-hidden="true"
                  />
                )}
              </div>
              <span className="build-step-label">{step.label}</span>
              {step.detail && <span className="build-step-detail">{step.detail}</span>}
            </li>
          );
        })}
      </ol>

      <div className="build-progress">
        <div
          className="progress-track"
          role="progressbar"
          aria-label={`${build.title} ready questions`}
          aria-valuenow={build.readyCount}
          aria-valuemin={0}
          aria-valuemax={build.settings.total}
        >
          <div className="progress-fill info" style={{ width: `${pct}%` }} />
        </div>
        <span className="build-progress-count">{build.readyCount} / {build.settings.total} ready</span>
      </div>

      <div className="build-telemetry">
        <span className="build-type-counts">
          Multiple choice: {multipleChoiceReady} / {build.settings.multipleChoice}
          {(build.settings.calculations > 0 || calculationsReady > 0) && (
            <> · Calculations: {calculationsReady} / {build.settings.calculations}</>
          )}
        </span>
        {activityLine && <span className="build-activity">{activityLine}</span>}
      </div>

      {retryText && (
        <p className="build-retry-telemetry">
          <LoaderCircle size={13} className={isActivelySpinning ? "ai-spinner" : "ai-spinner is-paused"} aria-hidden="true" />
          <span>{retryText}</span>
        </p>
      )}
    </div>
  );
}
