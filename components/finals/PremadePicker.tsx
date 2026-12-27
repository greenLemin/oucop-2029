"use client";

import { Check, FileText } from "lucide-react";
import { FEEDBACK_FIELD_LABEL, FEEDBACK_MODE_OPTIONS, type FeedbackMode } from "@/lib/finals/feedback-mode";
import { bookletVersion, examDocumentId, isMockVersion, premadeTimerOptions, versionTitle } from "@/lib/finals/premade";
import { useCitationDrawer } from "./citation-drawer-context";
import { attemptLink } from "./client";
import type { PracticeFormat, VersionActivity } from "@/lib/finals/types";

export function PremadePicker({ activity, course, versions, details, minutes, points, value, onSelect, documents, name }: {
  activity: VersionActivity[];
  course: string;
  versions: string[];
  details: PracticeFormat["versions"];
  minutes?: number;
  points?: number;
  value: string;
  onSelect: (version: string) => void;
  documents: { id: string }[];
  name: string;
}) {
  const { openCitation } = useCitationDrawer();
  const groups = [
    { label: "Practice exams", versions: versions.filter((version) => !isMockVersion(version)) },
    { label: "Mock exams", versions: versions.filter(isMockVersion) },
  ].filter((group) => group.versions.length);
  const links = [
    { id: examDocumentId(value), label: "Exam PDF" },
    { id: examDocumentId(value, true), label: "Answer key PDF" },
  ].filter(({ id }) => documents.some((doc) => doc.id === id));

  const selected = details[value];
  const showPoints = points && (course !== "pharmacy-practice-iii" || isMockVersion(value));
  return <>
    <div className="version-groups">
      {groups.map((group) => (
        <fieldset key={group.label}>
          <legend>{group.label}</legend>
          <div className="version-grid">
            {group.versions.map((version) => {
              const { total, written } = details[version];
              const attempt = activity.find(item => item.version === version);
              const status = attempt ? attempt.submittedAt ? "Done" : "Saved" : "";
              const questionSummary = total + " questions" + (written ? " · " + written + " written" : "");
              const description = questionSummary + (status ? " · " + status : "");
              const ariaLabel = versionTitle(version) + (status ? " " + status : "") + " · " + questionSummary;
              return (
                <label className="version-card" key={version} title={description}>
                  <input type="radio" name={name} value={version} checked={version === value}
                    aria-label={ariaLabel} onChange={() => onSelect(version)} />
                  <span>{version === value && <Check size={15} aria-hidden="true" />}{bookletVersion(version)}</span>
                  {status && <small>{status}</small>}
                </label>
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
    <div className="exam-summary">
      <p aria-live="polite">
        <strong>{versionTitle(value)}</strong> · {selected.total} questions
        {selected.written ? ` (${selected.total - selected.written} MC, ${selected.written} written)` : ""}
        {showPoints ? ` · ${selected.total * points} pts` : ""}
        {minutes ? ` · ${minutes} min suggested` : ""}
      </p>
      {links.length > 0 && (
        <div className="button-row" role="group" aria-label={versionTitle(value) + " resources"}>
          {links.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="text-link"
              aria-label={`Open ${label}`}
              onClick={(event) =>
                openCitation(
                  {
                    course,
                    documentId: id,
                    page: null,
                    label,
                  },
                  event.currentTarget,
                )
              }
            >
              <FileText size={15} aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  </>;
}

export function ExamSettings({ course, version, previous, mode, minutes, suggestedMinutes, setMode, setMinutes, busy, onStart }: {
  course: string; version: string; previous?: VersionActivity; mode: FeedbackMode; minutes: string; suggestedMinutes?: number; busy: boolean;
  setMode: (value: FeedbackMode) => void; setMinutes: (value: string) => void; onStart?: () => void;
}) {
  const examLabel = (isMockVersion(version) ? "mock exam " : "practice exam ") + bookletVersion(version);
  const timerOptions = premadeTimerOptions(suggestedMinutes);
  const resumable = Boolean(previous && !previous.submittedAt);
  const completed = Boolean(previous && previous.submittedAt);

  return <>
    <div className="exam-preferences">
      <div className="exam-preference-fields">
        <fieldset>
          <legend>{FEEDBACK_FIELD_LABEL}</legend>
          <div className="segmented-control" role="group" aria-label={FEEDBACK_FIELD_LABEL}>
            {FEEDBACK_MODE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={mode === option.value}
                onClick={() => setMode(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </fieldset>
        <div className="timer-group">
          <label className="field">Timer
            <select value={minutes} onChange={event => setMinutes(event.target.value)}>
              <option value="">Untimed</option>
              {timerOptions.map((option) => (
                <option key={option.value} value={String(option.value)}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          {suggestedMinutes ? (
            <p className="timer-hint">{suggestedMinutes} minutes (suggested) available</p>
          ) : null}
        </div>
      </div>
      <div className="launch-bar">
        {resumable && previous ? (
          <>
            <a className="button primary" href={attemptLink(course, previous.id)}>
              {"Resume " + examLabel}
            </a>
            <button className="button secondary" type={onStart ? "button" : "submit"} disabled={busy} onClick={onStart}>
              {busy ? "Starting…" : "Start new attempt"}
            </button>
            <p className="launch-note">Settings apply to a new attempt</p>
          </>
        ) : completed && previous ? (
          <>
            <a className="button primary" href={attemptLink(course, previous.id, { review: true }) + "&section=history&result=all"}>
              View results
            </a>
            <button className="button secondary" type={onStart ? "button" : "submit"} disabled={busy} onClick={onStart}>
              {busy ? "Starting…" : "Retake " + examLabel}
            </button>
            <p className="launch-note">Settings apply to a new attempt</p>
          </>
        ) : (
          <button className="button primary" type={onStart ? "button" : "submit"} disabled={busy} onClick={onStart}>
            {busy ? "Starting…" : "Start " + examLabel}
          </button>
        )}
      </div>
    </div>
  </>;
}
