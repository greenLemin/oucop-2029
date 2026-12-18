"use client";

import { useEffect, useState, type ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import { hasPracticeDrills, resolvePracticeTool, type PracticeTool } from "@/lib/finals/practice-tools";
import type { AttemptSummary, DocumentSummary, Objective, PracticeFormat, VersionActivity } from "@/lib/finals/types";
import { messageFrom } from "./client";
import { ExamSettings, PremadePicker } from "./PremadePicker";
import { Notice, PracticeChoices } from "./Shared";

export type PracticeHistoryItem = AttemptSummary & { needsRefresh?: boolean };

export type PracticeWorkspaceData = {
  open: AttemptSummary | null;
  expired: AttemptSummary | null;
  versionActivity: VersionActivity[];
  history: PracticeHistoryItem[];
  loadingHistory: boolean;
  activityUnavailable?: boolean;
};

export type PracticeAdapter = {
  data: PracticeWorkspaceData;
  error?: string;
  premadeUnavailable?: ReactNode;
  startPremade: (options: { version: string; mode: "exam" | "study"; minutes?: number }) => Promise<void>;
  startQuickDrill: (focus: string) => Promise<void>;
  startCalculationDrill: (calculationFocus: string) => Promise<void>;
  openAttempt: (id: string) => void;
  aiWorkspace: (props: { onPremade?: () => void }) => ReactNode;
  onToolChange?: (tool: PracticeTool) => void;
};

export function PracticeWorkspace({
  course,
  documents,
  objectives,
  versions,
  format,
  calculationTopics,
  initialTool,
  premadeName = "version",
  adapter,
}: {
  course: string;
  documents: Pick<DocumentSummary, "id">[];
  objectives: Objective[];
  versions: string[];
  format: PracticeFormat;
  calculationTopics: string[];
  initialTool?: PracticeTool;
  premadeName?: string;
  adapter: PracticeAdapter;
}) {
  const hasPremade = versions.length > 0;
  const hasDrills = hasPracticeDrills(hasPremade, calculationTopics);
  const [tool, setTool] = useState<PracticeTool>(() =>
    resolvePracticeTool(initialTool, hasPremade, calculationTopics),
  );
  const [version, setVersion] = useState(versions[0] ?? "");
  const [mode, setMode] = useState<"exam" | "study">("exam");
  const [minutes, setMinutes] = useState("");
  const [focus, setFocus] = useState("mixed");
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      if (id && objectives.some((item) => item.id === id)) setFocus(id);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives]);

  useEffect(() => {
    const url = new URL(window.location.href);
    const param = url.searchParams.get("tool");
    if (param === "drills" && !hasDrills) {
      const resolved = resolvePracticeTool(param, hasPremade, calculationTopics);
      url.searchParams.set("tool", resolved);
      window.history.replaceState(window.history.state, "", url);
    }
  }, [calculationTopics, hasDrills, hasPremade]);

  useEffect(() => {
    const restore = () => {
      const param = new URLSearchParams(window.location.search).get("tool");
      setTool(resolvePracticeTool(param, hasPremade, calculationTopics));
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [calculationTopics, hasPremade]);

  function selectTool(next: PracticeTool) {
    const resolved = resolvePracticeTool(next, hasPremade, calculationTopics);
    setTool(resolved);
    if (adapter.onToolChange) {
      adapter.onToolChange(resolved);
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set("tool", resolved);
    window.history.pushState(window.history.state, "", url);
  }

  async function runStart(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setLocalError("");
    try {
      await task();
    } catch (cause) {
      setLocalError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  const { open, expired, versionActivity, history, loadingHistory, activityUnavailable } = adapter.data;
  const visibleError = localError || adapter.error || "";
  const ledgerAttempts = tool === "drills" ? history.filter(({ kind }) => kind === "drill") : history;
  const topics = [...new Set(objectives.map(({ topic }) => topic))];

  return (
    <div className="workspace">
      <PracticeChoices selected={tool} onSelect={selectTool} hasPremade={hasPremade} hasDrills={hasDrills} />
      {activityUnavailable && (
        <Notice error>
          Couldn’t check for unfinished or timed practice.{" "}
          <a className="text-link" href={courseLink(course) + "?view=practice"}>
            Try again
          </a>
        </Notice>
      )}
      {expired && (
        <div className="resume">
          <div>
            <strong>Time ended</strong>
            <p>{expired.title}</p>
          </div>
          <button className="button secondary" type="button" onClick={() => adapter.openAttempt(expired.id)}>
            View results
          </button>
        </div>
      )}
      {open && (
        <div className="resume">
          <div>
            <strong>{open.title} in progress</strong>
            <p>
              {open.answered} of {open.total} answered
            </p>
          </div>
          <button className="button secondary" type="button" onClick={() => adapter.openAttempt(open.id)}>
            Resume {open.version || open.customExamId || open.kind === "ai" ? "exam" : "practice"}
          </button>
        </div>
      )}
      {visibleError && <Notice error>{visibleError}</Notice>}

      {tool === "premade" && hasPremade && (
        <section className="panel practice-panel practice-primary" aria-labelledby="exam-launch-title">
          <h2 id="exam-launch-title">Choose an exam</h2>
          {adapter.premadeUnavailable ? (
            adapter.premadeUnavailable
          ) : (
            <form
              className="form-stack"
              onSubmit={(event) => {
                event.preventDefault();
                if (!version) return;
                void runStart(() =>
                  adapter.startPremade({
                    version,
                    mode,
                    ...(minutes ? { minutes: Number(minutes) } : {}),
                  }),
                );
              }}
            >
              <PremadePicker
                activity={versionActivity}
                course={course}
                versions={versions}
                details={format.versions}
                minutes={format.suggestedMinutes}
                points={format.pointsPerQuestion}
                value={version}
                onSelect={setVersion}
                documents={documents}
                name={premadeName}
              />
              <ExamSettings
                version={version}
                mode={mode}
                minutes={minutes}
                setMode={setMode}
                setMinutes={setMinutes}
                busy={busy}
              />
            </form>
          )}
        </section>
      )}

      {tool === "drills" && hasPremade && (
        <section className="panel practice-panel" aria-labelledby="drill-launch-title">
          <div className="panel-heading">
            <RotateCcw aria-hidden="true" size={20} />
            <h2 id="drill-launch-title">Quick drills</h2>
          </div>
          <p>Practice up to 10 questions with immediate feedback.</p>
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void runStart(() => adapter.startQuickDrill(focus));
            }}
          >
            <label className="field">
              What to practice
              <select value={focus} onChange={(event) => setFocus(event.target.value)}>
                <option value="mixed">Mixed practice</option>
                {topics.map((topic) => (
                  <optgroup key={topic} label={topic}>
                    <option value={topic}>All {topic}</option>
                    {objectives
                      .filter((item) => item.topic === topic)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.id} · {item.title}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? "Starting…" : "Start drill"}
            </button>
          </form>
        </section>
      )}

      {tool === "drills" && calculationTopics.length > 0 && (
        <section className="panel" aria-labelledby="calculation-drill">
          <div className="panel-heading">
            <h2 id="calculation-drill">Practice calculations</h2>
          </div>
          <p>Three written problems with fresh values and immediate feedback.</p>
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void runStart(() => adapter.startCalculationDrill(calculationFocus));
            }}
          >
            <label className="field narrow">
              Calculation topic
              <select value={calculationFocus} onChange={(event) => setCalculationFocus(event.target.value)}>
                <option value="mixed">Mixed calculations</option>
                {calculationTopics.map((topic) => (
                  <option key={topic} value={topic}>
                    {topic}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className="button secondary" disabled={busy}>
              {busy ? "Starting…" : "Start calculation drill"}
            </button>
          </form>
        </section>
      )}

      <div className="ai-workspace" hidden={tool !== "ai"}>
        {adapter.aiWorkspace({ onPremade: hasPremade ? () => selectTool("premade") : undefined })}
      </div>

      <RecentAttemptsLedger
        course={course}
        loading={loadingHistory}
        attempts={ledgerAttempts}
        open={adapter.openAttempt}
      />
    </div>
  );
}

function RecentAttemptsLedger({
  attempts,
  open,
  course,
  loading,
}: {
  attempts: PracticeHistoryItem[];
  open: (id: string) => void;
  course: string;
  loading: boolean;
}) {
  if (loading) {
    return (
      <p role="status" className="muted">
        Checking for saved attempts…
      </p>
    );
  }
  if (!attempts.length) return null;
  return (
    <section className="ledger-section" aria-labelledby="recent-attempts-title">
      <div className="ledger-heading">
        <div className="ledger-heading-title">
          <h2 id="recent-attempts-title">Recent attempts</h2>
        </div>
        <a className="text-link history-link" href={courseLink(course) + "?view=review&section=history"}>
          View all history
        </a>
      </div>
      <ul className="content-list">
        {attempts.slice(0, 3).map((item) => {
          const pct = item.submittedAt && item.total ? Math.round(((item.score ?? 0) / item.total) * 100) : null;
          const tone = pct === null ? "" : pct >= 80 ? "correct" : pct >= 60 ? "missed" : "danger";
          return (
            <li className="content-row" key={item.id}>
              <div>
                <strong>{item.title}</strong>
                <p>
                  {item.needsRefresh
                    ? "Could not verify the answer key. Your progress is saved."
                    : item.submittedAt
                      ? `${item.score ?? 0}/${item.total} correct`
                      : `${item.answered}/${item.total} answered`}
                </p>
              </div>
              <div className="button-row" style={{ flex: "none" }}>
                {pct !== null && !item.needsRefresh && <span className={"status-tag " + tone}>{pct}%</span>}
                <button className="button secondary small" type="button" onClick={() => open(item.id)}>
                  {item.needsRefresh && item.submittedAt ? "Retry" : item.submittedAt ? "Results" : "Resume"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
