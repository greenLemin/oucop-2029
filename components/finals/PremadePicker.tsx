"use client";

import { useRef } from "react";
import { Check, FileText } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import { bookletVersion, examDocumentId, isMockVersion, versionTitle } from "@/lib/finals/premade";
import { attemptLink } from "./client";
import type { PracticeFormat, VersionActivity } from "@/lib/finals/types";
import { useTabIndicator } from "./useTabIndicator";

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
      {(previous || links.length > 0) && (
        <div className="button-row" role="group" aria-label={versionTitle(value) + " resources"}>
          {previous && <a className="text-link version-attempt" aria-label={previous.submittedAt ? "View results" : "Resume " + versionTitle(value)}
            href={attemptLink(course, previous.id) + (previous.submittedAt ? "&section=history" : "")}>
            {previous.submittedAt ? "Results" : "Resume"}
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

export function ExamSettings({ version, mode, minutes, setMode, setMinutes, busy, onStart }: {
  version: string; mode: "exam" | "study"; minutes: string; busy: boolean;
  setMode: (value: "exam" | "study") => void; setMinutes: (value: string) => void; onStart?: () => void;
}) {
  const modeRef = useRef<HTMLDivElement>(null);
  const indicator = useTabIndicator(modeRef, mode);

  return <>
    <div className="exam-preferences">
      <fieldset>
        <legend>Show answers</legend>
        <div
          ref={modeRef}
          className="segmented-control"
          role="group"
          aria-label="Feedback mode"
          data-indicator-ready={indicator.ready ? "true" : undefined}
          data-indicator-animate={indicator.animate ? "true" : undefined}
        >
          <button type="button" aria-pressed={mode === "exam"} onClick={() => setMode("exam")}>After submission</button>
          <button type="button" aria-pressed={mode === "study"} onClick={() => setMode("study")}>After each question</button>
          <span className="segmented-control-thumb" aria-hidden="true" style={indicator.style} />
        </div>
      </fieldset>
      <label className="field">Timer
        <select value={minutes} onChange={event => setMinutes(event.target.value)}>
          <option value="">Untimed</option>
          {[45, 60, 75, 90, 120].map(n => <option key={n} value={n}>{n} minutes</option>)}
        </select>
      </label>
      <div className="launch-bar">
        <button className="button primary" type={onStart ? "button" : "submit"} disabled={busy} onClick={onStart}>
          {busy ? "Starting…" : "Start " + (isMockVersion(version) ? "mock exam " : "practice exam ") + bookletVersion(version)}
        </button>
      </div>
    </div>
  </>;
}
