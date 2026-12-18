"use client";

import { useId, useState } from "react";
import { Check, FileText } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import { FEEDBACK_TIMING_LABEL, modeLabel, modeOptionLabel, timerOptionsFor, type PracticeMode } from "@/lib/finals/mode-labels";
import { bookletVersion, examDocumentId, isMockVersion, versionTitle } from "@/lib/finals/premade";
import { attemptLink } from "./client";
import { ConfirmDialog } from "./ConfirmDialog";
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
  const groups = [
    { label: "Practice exams", versions: versions.filter((version) => !isMockVersion(version)) },
    { label: "Mock exams", versions: versions.filter(isMockVersion) },
  ].filter((group) => group.versions.length);
  const links = [
    { id: examDocumentId(value), label: "Exam PDF" },
    { id: examDocumentId(value, true), label: "Answer key PDF" },
  ].filter(({ id }) => documents.some((doc) => doc.id === id));

  const previous = activity.find(item => item.version === value);
  const completed = previous?.submittedAt ? previous : undefined;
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
              const description = total + " questions" + (written ? " · " + written + " written" : "") + (status ? " · " + status : "");
              return (
                <label className="version-card" key={version} title={description}>
                  <input type="radio" name={name} value={version} checked={version === value}
                    aria-label={versionTitle(version) + " " + description} onChange={() => onSelect(version)} />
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
      {(completed || links.length > 0) && (
        <div className="button-row" role="group" aria-label={versionTitle(value) + " resources"}>
          {completed && <a className="text-link version-attempt" aria-label="View results"
            href={attemptLink(course, completed.id) + "&section=history"}>
            Results
          </a>}
          {links.map(({ id, label }) => (
            <a key={id} className="text-link" target="_blank" rel="noreferrer" aria-label={`Open ${label}`}
              href={sourceLink(course, { documentId: id, page: null, label })}>
              <FileText size={15} aria-hidden="true" />{label}
            </a>
          ))}
        </div>
      )}
    </div>
  </>;
}

export function ExamSettings({
  version,
  mode,
  minutes,
  suggestedMinutes,
  savedAttempt,
  resumeHref,
  onResume,
  setMode,
  setMinutes,
  busy,
  onStart,
  onStartFresh,
}: {
  version: string;
  mode: PracticeMode;
  minutes: string;
  suggestedMinutes?: number;
  savedAttempt?: VersionActivity;
  resumeHref?: string;
  onResume?: (attemptId: string) => void;
  busy: boolean;
  setMode: (value: PracticeMode) => void;
  setMinutes: (value: string) => void;
  onStart?: () => void;
  onStartFresh?: () => Promise<void> | void;
}) {
  const [confirmFresh, setConfirmFresh] = useState(false);
  const noteId = useId();
  const examName = (isMockVersion(version) ? "mock exam " : "practice exam ") + bookletVersion(version);
  const timerOptions = timerOptionsFor(suggestedMinutes);
  const freshSettingsSummary = `${modeLabel(mode)} · ${minutes ? `${minutes} minutes` : "Untimed"}`;

  return <>
    <div className="exam-preferences">
      {savedAttempt && (
        <p id={noteId} className="exam-preferences-note">
          Saved attempt keeps its original settings. Changes below apply only to a fresh attempt.
        </p>
      )}
      <fieldset aria-describedby={savedAttempt ? noteId : undefined}>
        <legend>{FEEDBACK_TIMING_LABEL}</legend>
        <div className="segmented-control" role="group" aria-label={FEEDBACK_TIMING_LABEL}>
          <button type="button" aria-pressed={mode === "exam"} onClick={() => setMode("exam")}>{modeOptionLabel("exam")}</button>
          <button type="button" aria-pressed={mode === "study"} onClick={() => setMode("study")}>{modeOptionLabel("study")}</button>
        </div>
      </fieldset>
      <label className="field">Timer
        <select value={minutes} aria-describedby={savedAttempt ? noteId : undefined} onChange={event => setMinutes(event.target.value)}>
          <option value="">Untimed</option>
          {timerOptions.map(n => (
            <option key={n} value={n}>
              {n} minutes{suggestedMinutes === n ? " (suggested)" : ""}
            </option>
          ))}
        </select>
      </label>
      <div className="launch-bar">
        {savedAttempt ? (
          <>
            {resumeHref ? (
              <a className="button primary" href={resumeHref}>
                {"Resume " + examName}
              </a>
            ) : (
              <button className="button primary" type="button" disabled={busy} onClick={() => onResume?.(savedAttempt.id)}>
                {"Resume " + examName}
              </button>
            )}
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={() => setConfirmFresh(true)}
            >
              {busy ? "Starting…" : "Start fresh attempt"}
            </button>
          </>
        ) : (
          <button className="button primary" type={onStart ? "button" : "submit"} disabled={busy} onClick={onStart}>
            {busy ? "Starting…" : "Start " + examName}
          </button>
        )}
      </div>
    </div>
    <ConfirmDialog
      open={confirmFresh && Boolean(savedAttempt)}
      title={`Start fresh ${examName}?`}
      message={`Your saved ${examName} will remain in attempt history while a new attempt starts (${freshSettingsSummary}).`}
      confirmLabel="Start fresh attempt"
      cancelLabel="Keep saved attempt"
      tone="primary"
      onClose={() => setConfirmFresh(false)}
      onConfirm={async () => {
        if (onStartFresh) await onStartFresh();
        else if (onStart) onStart();
      }}
    />
  </>;
}
