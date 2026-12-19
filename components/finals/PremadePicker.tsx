"use client";

import { Check, FileText } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import {
  bookletVersion,
  examDocumentId,
  isMockVersion,
  versionTitle,
} from "@/lib/finals/premade";
import { attemptLink } from "./client";
import type { PracticeFormat, VersionActivity } from "@/lib/finals/types";

export function PremadePicker({
  activity,
  course,
  versions,
  details,
  minutes,
  points,
  value,
  onSelect,
  documents,
  name,
}: {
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
  const groups = [
    {
      label: "Practice exams",
      versions: versions.filter((version) => !isMockVersion(version)),
    },
    { label: "Mock exams", versions: versions.filter(isMockVersion) },
  ].filter((group) => group.versions.length);
  const links = [
    { id: examDocumentId(value), label: "Exam PDF" },
    { id: examDocumentId(value, true), label: "Answer key PDF" },
  ].filter(({ id }) => documents.some((doc) => doc.id === id));

  const selected = details[value];
  const showPoints =
    points && (course !== "pharmacy-practice-iii" || isMockVersion(value));
  return (
    <>
      <div className="version-groups">
        {groups.map((group) => (
          <fieldset key={group.label}>
            <legend>{group.label}</legend>
            <div className="version-grid">
              {group.versions.map((version) => {
                const { total, written } = details[version];
                const attempt = activity.find(
                  (item) => item.version === version,
                );
                const status = attempt
                  ? attempt.submittedAt
                    ? "Done"
                    : "Saved"
                  : "";
                const description =
                  total +
                  " questions" +
                  (written ? " · " + written + " written" : "") +
                  (status ? " · " + status : "");
                return (
                  <label
                    className="version-card"
                    key={version}
                    title={description}
                  >
                    <input
                      type="radio"
                      name={name}
                      value={version}
                      checked={version === value}
                      aria-label={versionTitle(version) + " " + description}
                      onChange={() => onSelect(version)}
                    />
                    <span>
                      {version === value && (
                        <Check size={15} aria-hidden="true" />
                      )}
                      {bookletVersion(version)}
                    </span>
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
          {selected.written
            ? ` (${selected.total - selected.written} MC, ${selected.written} written)`
            : ""}
          {showPoints ? ` · ${selected.total * points} pts` : ""}
          {minutes ? ` · ${minutes} min suggested` : ""}
        </p>
        {links.length > 0 && (
          <div
            className="button-row"
            role="group"
            aria-label={versionTitle(value) + " resources"}
          >
            {links.map(({ id, label }) => (
              <a
                key={id}
                className="text-link"
                target="_blank"
                rel="noreferrer"
                aria-label={`Open ${label}`}
                href={sourceLink(course, { documentId: id, page: null, label })}
              >
                <FileText size={15} aria-hidden="true" />
                {label}
              </a>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

const timerPresets = [45, 60, 75, 90, 120];

export function ExamSettings({
  course,
  version,
  previous,
  mode,
  minutes,
  suggestedMinutes,
  setMode,
  setMinutes,
  busy,
  onStart,
}: {
  course: string;
  version: string;
  previous?: VersionActivity;
  mode: "exam" | "study";
  minutes: string;
  suggestedMinutes?: number;
  busy: boolean;
  setMode: (value: "exam" | "study") => void;
  setMinutes: (value: string) => void;
  onStart?: () => void;
}) {
  const examLabel =
    (isMockVersion(version) ? "mock exam " : "practice exam ") +
    bookletVersion(version);
  const timerOptions =
    suggestedMinutes && !timerPresets.includes(suggestedMinutes)
      ? [...timerPresets, suggestedMinutes].sort((a, b) => a - b)
      : timerPresets;
  const resumable = Boolean(previous && !previous.submittedAt);
  const completed = Boolean(previous && previous.submittedAt);

  return (
    <>
      <div className="exam-preferences">
        <fieldset>
          <legend>Feedback mode</legend>
          <div
            className="segmented-control mode-control"
            role="group"
            aria-label="Feedback mode"
          >
            <button
              type="button"
              aria-pressed={mode === "exam"}
              onClick={() => setMode("exam")}
            >
              <span className="mode-title">Exam mode</span>
              <span className="mode-hint">Answers after submission</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === "study"}
              onClick={() => setMode("study")}
            >
              <span className="mode-title">Study mode</span>
              <span className="mode-hint">Answers after each question</span>
            </button>
          </div>
        </fieldset>
        <label className="field">
          Timer
          <select
            value={minutes}
            onChange={(event) => setMinutes(event.target.value)}
          >
            <option value="">Untimed</option>
            {timerOptions.map((n) => (
              <option key={n} value={String(n)}>
                {n} minutes{suggestedMinutes === n ? " (Suggested)" : ""}
              </option>
            ))}
          </select>
        </label>
        <div className="launch-bar">
          {resumable && previous ? (
            <>
              <a
                className="button primary"
                href={attemptLink(course, previous.id)}
              >
                {"Resume " + examLabel}
              </a>
              <button
                className="button secondary"
                type={onStart ? "button" : "submit"}
                disabled={busy}
                onClick={onStart}
              >
                {busy ? "Starting…" : "Start new attempt"}
              </button>
            </>
          ) : (
            <>
              <button
                className="button primary"
                type={onStart ? "button" : "submit"}
                disabled={busy}
                onClick={onStart}
              >
                {busy ? "Starting…" : "Start " + examLabel}
              </button>
              {completed && previous && (
                <a
                  className="button secondary"
                  href={attemptLink(course, previous.id) + "&section=history"}
                >
                  View results
                </a>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
