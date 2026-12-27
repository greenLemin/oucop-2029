"use client";

import { useEffect, useState } from "react";
import { courseLink } from "@/lib/finals/links";
import { resolvePracticeTool, type CoursePracticeCapabilities, type PracticeTool } from "@/lib/finals/practice-tool";
import type { VersionActivity, AttemptSummary, DocumentSummary, Objective, PracticeFormat } from "@/lib/finals/types";
import { attemptLink } from "./client";
import { Notice, PracticeChoices } from "./Shared";
import { CustomExams } from "./CustomExams";
import { ExamSettings, PremadePicker } from "./PremadePicker";
import { QuickDrillsPanel } from "./QuickDrillsPanel";
import { useStartAttempt } from "./useStartAttempt";

export function Practice({ customOnly, documents, course, versions, objectives, versionActivity, open, expired, activityUnavailable, capabilities, format }: {
  customOnly?: boolean; documents: DocumentSummary[]; course: string; versions: string[]; objectives: Objective[];
  versionActivity: VersionActivity[];
  open: AttemptSummary | null; expired: AttemptSummary | null; activityUnavailable: boolean; capabilities: CoursePracticeCapabilities; format: PracticeFormat;
}) {
  const { hasPremade: hasPreset, hasCatalogDrills, hasDrills, calculationTopics, initialTool } = capabilities;
  const [tool, setTool] = useState<PracticeTool>(() => resolvePracticeTool(initialTool, capabilities));
  const [aiActivated, setAiActivated] = useState(() => resolvePracticeTool(initialTool, capabilities) === "ai");
  const [prevCourse, setPrevCourse] = useState(course);
  if (prevCourse !== course) {
    setPrevCourse(course);
    setAiActivated(tool === "ai");
  }
  const [version, setVersion] = useState(versions[0]);
  const [mode, setMode] = useState<"exam" | "study">("exam");
  const [minutes, setMinutes] = useState("");
  const [focus, setFocus] = useState("mixed");
  useEffect(() => { const timer = window.setTimeout(() => { const id = new URLSearchParams(window.location.search).get("objective"); if (id && objectives.some(o => o.id === id)) setFocus(id); }, 0); return () => window.clearTimeout(timer); }, [objectives]);
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const { start, busy, error } = useStartAttempt(course);

  useEffect(() => {
    const restore = () => {
      const requested = new URLSearchParams(location.search).get("tool");
      const resolved = resolvePracticeTool(requested, { hasPremade: hasPreset, hasDrills });
      if (resolved === "ai") setAiActivated(true);
      setTool(resolved);
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [hasDrills, hasPreset]);

  function selectTool(next: PracticeTool) {
    const resolved = resolvePracticeTool(next, { hasPremade: hasPreset, hasDrills });
    const url = new URL(location.href);
    url.searchParams.set("tool", resolved);
    window.history.pushState(window.history.state, "", url);
    if (resolved === "ai") setAiActivated(true);
    setTool(resolved);
  }

  return <div className="workspace">
    <PracticeChoices selected={tool} onSelect={selectTool} hasPremade={hasPreset} hasDrills={hasDrills} />
    {activityUnavailable && (
      <Notice error>
        <span className="notice-layout">
          <span>Couldn’t check for unfinished or timed practice.</span>
          <span className="notice-actions">
            <a className="text-link" href={courseLink(course) + "?view=practice"}>Try again</a>
          </span>
        </span>
      </Notice>
    )}
    {expired && <div className="resume">
      <div><strong>Time ended</strong><p>{expired.title}</p></div>
      <a className="button secondary" href={attemptLink(course, expired.id, { review: true })}>View results</a>
    </div>}
    {open && <div className="resume">
      <div><strong>{open.title} in progress</strong><p>{open.answered} of {open.total} answered</p></div>
      <a className="button secondary" href={attemptLink(course, open.id)}>Resume {open.version || open.customExamId ? "exam" : "practice"}</a>
    </div>}
    {error && <Notice error>{error}</Notice>}
    {tool === "premade" && hasPreset &&
      <section className="panel practice-panel practice-primary" aria-labelledby="exam-launch-title">
        <h2 id="exam-launch-title">Choose an exam</h2>
        <form className="form-stack" onSubmit={(event) => {
          event.preventDefault();
          void start({ version, mode, ...(minutes ? { minutes: Number(minutes) } : {}) });
        }}>
          <PremadePicker activity={versionActivity} course={course} versions={versions} details={format.versions} minutes={format.suggestedMinutes} points={format.pointsPerQuestion}
            value={version} onSelect={setVersion} documents={documents} name="version" />

          <ExamSettings course={course} version={version} previous={versionActivity.find(item => item.version === version)}
            mode={mode} minutes={minutes} suggestedMinutes={format.suggestedMinutes}
            setMode={setMode} setMinutes={setMinutes} busy={busy} />
        </form>
      </section>}

    {tool === "drills" && hasDrills && (
      <QuickDrillsPanel
        hasCatalogDrills={hasCatalogDrills}
        objectives={objectives}
        calculationTopics={calculationTopics}
        focus={focus}
        onFocusChange={setFocus}
        calculationFocus={calculationFocus}
        onCalculationFocusChange={setCalculationFocus}
        busy={busy}
        onStartQuickDrill={() => void start({ mode: "study", focus })}
        onStartCalculationDrill={() => void start({ mode: "study", calculationFocus })}
      />
    )}

    {aiActivated && (
      <div className="ai-workspace" hidden={tool !== "ai"}>
        <CustomExams key={course} course={course} objectives={objectives} documents={documents} customOnly={customOnly}
          onPremade={hasPreset ? () => selectTool("premade") : undefined} />
      </div>
    )}
  </div>;
}
