"use client";

import { useEffect, useState } from "react";
import type { DrillPoolItem } from "@/lib/finals/drill-pool";
import { courseApi, courseLink } from "@/lib/finals/links";
import { resolveDrillFocus, resolveDrillFocusStatus, resolvePracticeTool, type CoursePracticeCapabilities, type PracticeTool } from "@/lib/finals/practice-tool";
import type { VersionActivity, AttemptSummary, DocumentSummary, Objective, PracticeFormat } from "@/lib/finals/types";
import { attemptLink, readData } from "./client";
import { Notice, PracticeChoices } from "./Shared";
import { CustomExams } from "./CustomExams";
import { ExamSettings, PremadePicker } from "./PremadePicker";
import { QuickDrillsPanel, type QuickDrillLaunchConfig } from "./QuickDrillsPanel";
import { useStartAttempt } from "./useStartAttempt";

export function Practice({ customOnly, documents, course, versions, objectives, versionActivity, open, expired, activityUnavailable, capabilities, format }: {
  customOnly?: boolean; documents: DocumentSummary[]; course: string; versions: string[]; objectives: Objective[];
  versionActivity: VersionActivity[];
  open: AttemptSummary | null; expired: AttemptSummary | null; activityUnavailable: boolean; capabilities: CoursePracticeCapabilities; format: PracticeFormat;
}) {
  const { hasPremade: hasPreset, hasCatalogDrills, drillableObjectiveIds, hasDrills, calculationTopics, initialTool } = capabilities;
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
  const [initialObjectiveId, setInitialObjectiveId] = useState<string | undefined>(undefined);
  const [unavailableObjective, setUnavailableObjective] = useState<Objective | undefined>(undefined);
  const [drillItems, setDrillItems] = useState<DrillPoolItem[] | undefined>(undefined);
  const [drillPoolLoading, setDrillPoolLoading] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      const resolved = resolveDrillFocus(id, objectives, drillableObjectiveIds);
      const status = resolveDrillFocusStatus(id, objectives, drillableObjectiveIds);
      setInitialObjectiveId(resolved === "mixed" ? undefined : resolved);
      setUnavailableObjective(status.kind === "unavailable" ? status.objective : undefined);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives, drillableObjectiveIds]);
  useEffect(() => {
    if (tool !== "drills" || !hasCatalogDrills || drillItems !== undefined) return;
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      setDrillPoolLoading(true);
      void fetch(courseApi(course) + "?view=drill-pool", { cache: "no-store" })
        .then(readData<{ items: DrillPoolItem[] }>)
        .then((data) => {
          if (active) setDrillItems(data.items);
        })
        .catch(() => {
          // Allow launching drills even if live counts are temporarily unavailable.
        })
        .finally(() => {
          if (active) setDrillPoolLoading(false);
        });
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [course, drillItems, hasCatalogDrills, tool]);
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const { start, busy, error } = useStartAttempt(course);

  function startQuickDrill(config: QuickDrillLaunchConfig) {
    void start({
      mode: config.mode,
      pool: config.pool,
      count: config.count,
      ...(config.objectiveId
        ? { focus: config.objectiveId }
        : config.topics.length > 0
          ? { topics: config.topics }
          : { focus: "mixed" }),
      ...(config.mode === "exam" && config.minutes ? { minutes: config.minutes } : {}),
    });
  }

  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(location.search);
      const requested = params.get("tool");
      const resolved = resolvePracticeTool(requested, { hasPremade: hasPreset, hasDrills });
      const id = params.get("objective");
      const focus = resolveDrillFocus(id, objectives, drillableObjectiveIds);
      const status = resolveDrillFocusStatus(id, objectives, drillableObjectiveIds);
      setInitialObjectiveId(focus === "mixed" ? undefined : focus);
      setUnavailableObjective(status.kind === "unavailable" ? status.objective : undefined);
      if (resolved === "ai") setAiActivated(true);
      setTool(resolved);
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [drillableObjectiveIds, hasDrills, hasPreset, objectives]);

  function openAiForObjective(objectiveId: string) {
    const url = new URL(location.href);
    url.searchParams.set("tool", "ai");
    url.searchParams.set("objective", objectiveId);
    if (aiActivated) {
      location.assign(url);
      return;
    }
    window.history.pushState(window.history.state, "", url);
    setUnavailableObjective(undefined);
    setAiActivated(true);
    setTool("ai");
  }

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
        drillableObjectiveIds={drillableObjectiveIds}
        calculationTopics={calculationTopics}
        drillItems={drillItems}
        drillPoolLoading={drillPoolLoading}
        initialObjectiveId={initialObjectiveId}
        onClearInitialObjective={() => setInitialObjectiveId(undefined)}
        unavailableObjective={unavailableObjective}
        onOpenAiForObjective={openAiForObjective}
        onDismissUnavailableObjective={() => setUnavailableObjective(undefined)}
        calculationFocus={calculationFocus}
        onCalculationFocusChange={setCalculationFocus}
        busy={busy}
        onStartQuickDrill={startQuickDrill}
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
