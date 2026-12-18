"use client";

import { drillLengths, type DrillStatus, type DrillStatusCounts, type Objective } from "@/lib/finals/types";

const statusOptions: readonly [DrillStatus, string][] = [
  ["all", "All"],
  ["unused", "Unused"],
  ["incorrect", "Incorrect"],
  ["flagged", "Flagged"],
];

export function QuickDrillControls({
  objectives,
  focus,
  onFocusChange,
  status,
  onStatusChange,
  count,
  onCountChange,
  counts,
  countsLoading,
  countsError,
  busy,
  startLabel,
  submitType = "submit",
  onStart,
}: {
  objectives: Objective[];
  focus: string;
  onFocusChange: (next: string) => void;
  status: DrillStatus;
  onStatusChange: (next: DrillStatus) => void;
  count: number;
  onCountChange: (next: number) => void;
  counts: DrillStatusCounts | null;
  countsLoading?: boolean;
  countsError?: string;
  busy: boolean;
  startLabel: string;
  submitType?: "submit" | "button";
  onStart?: () => void;
}) {
  const topics = [...new Set(objectives.map(({ topic }) => topic))];
  const activeCount = counts ? counts[status] : undefined;
  const isEmpty = activeCount === 0;
  const planned = activeCount !== undefined && activeCount > 0 ? Math.min(count, activeCount) : undefined;
  const activeLabel = statusOptions.find(([value]) => value === status)?.[1].toLowerCase() ?? status;
  const buttonText = busy
    ? "Starting…"
    : planned !== undefined
      ? `${startLabel} (${planned} ${planned === 1 ? "question" : "questions"})`
      : startLabel;

  return <>
    <label className="field">What to practice
      <select value={focus} onChange={(event) => onFocusChange(event.target.value)}>
        <option value="mixed">Mixed practice</option>
        {topics.map((topic) => <optgroup key={topic} label={topic}>
          <option value={topic}>All {topic}</option>
          {objectives.filter((item) => item.topic === topic).map((item) => (
            <option key={item.id} value={item.id}>{item.id} · {item.title}</option>
          ))}
        </optgroup>)}
      </select>
    </label>

    <div className="field">
      <span>Question pool</span>
      <div className="filter-chips" role="group" aria-label="Filter drill questions by status">
        {statusOptions.map(([value, label]) => (
          <button
            key={value}
            type="button"
            className="filter-chip"
            aria-pressed={status === value}
            onClick={() => onStatusChange(value)}
          >
            {label} · {counts ? counts[value] : countsLoading ? "…" : "—"}
          </button>
        ))}
      </div>
    </div>

    <div className="field">
      <span>Questions</span>
      <div className="filter-chips" role="group" aria-label="Drill question count">
        {drillLengths.map((length) => (
          <button
            key={length}
            type="button"
            className="filter-chip"
            aria-pressed={count === length}
            onClick={() => onCountChange(length)}
          >
            {length}
          </button>
        ))}
      </div>
    </div>

    {isEmpty && (
      <p className="muted" role="status">
        No {activeLabel} questions match this selection. Choose another pool or topic.
      </p>
    )}
    {countsError && !counts && (
      <p className="muted" role="status">{countsError}</p>
    )}

    <button
      type={submitType}
      className="button primary"
      disabled={busy || isEmpty}
      onClick={submitType === "button" ? onStart : undefined}
    >
      {buttonText}
    </button>
  </>;
}
