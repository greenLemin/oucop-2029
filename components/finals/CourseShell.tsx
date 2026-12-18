"use client";

import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { courseLink } from "@/lib/finals/links";
import type { AttemptSummary, DocumentSummary, Objective, PracticeFormat, VersionActivity } from "@/lib/finals/types";
import type { GuestBanks } from "@/lib/finals/guest-store";
import { CourseBuildBanner, CourseBuildProvider } from "./CourseBuildContext";
import { CourseWorkspace } from "./CourseWorkspace";
import { GuestMerge } from "./GuestMerge";
import { GuestPractice } from "./GuestPractice";
import { Materials } from "./Materials";
import type { PracticeTool } from "./Shared";

export type CourseTab = "practice" | "review" | "tutor" | "ask" | "materials";

type Props = {
  course: string;
  customOnly?: boolean;
  signedIn: boolean;
  tabs: readonly CourseTab[];
  initialTab: CourseTab;
  initialTool?: PracticeTool;
  offlineHealthExams: boolean;
  documents: DocumentSummary[];
  objectives: Objective[];
  versions: string[];
  format: PracticeFormat;
  // Signed-in props
  versionActivity: VersionActivity[];
  open: AttemptSummary | null;
  expired: AttemptSummary | null;
  activityUnavailable: boolean;
  calculationTopics: string[];
  // Guest props
  revisions: GuestBanks["revisions"];
  drillableIds: string[];
  calculationDocuments: { id: string; title: string }[];
  guestObjectives: Objective[];
  historicalObjectives?: Objective[];
  practicePdf?: string;
};

const clientTabs = new Set<CourseTab>(["practice", "review", "materials"]);

export function CourseShell({
  course,
  customOnly,
  signedIn,
  tabs,
  initialTab,
  initialTool,
  offlineHealthExams,
  documents,
  objectives,
  versions,
  format,
  versionActivity,
  open,
  expired,
  activityUnavailable,
  calculationTopics,
  revisions,
  drillableIds,
  calculationDocuments,
  guestObjectives,
  historicalObjectives,
  practicePdf,
}: Props) {
  const path = courseLink(course);
  const [currentTab, setCurrentTab] = useState<CourseTab>(initialTab);
  const [practiceTool, setPracticeTool] = useState<PracticeTool>(
    initialTool ?? (versions.length ? "premade" : "ai"),
  );

  const tabLink = (tab: CourseTab) => path + (tab === "practice" ? "" : "?view=" + tab);

  const navigateTab = useCallback((nextTab: CourseTab, tool?: PracticeTool) => {
    setCurrentTab(nextTab);
    if (tool) setPracticeTool(tool);
    const url = new URL(window.location.href);
    url.searchParams.delete("attempt");
    url.searchParams.delete("question");
    if (nextTab === "practice") {
      url.searchParams.delete("view");
      url.searchParams.delete("section");
      url.searchParams.delete("filter");
      if (tool) url.searchParams.set("tool", tool);
    } else {
      url.searchParams.set("view", nextTab);
      url.searchParams.delete("tool");
      if (nextTab !== "review") {
        url.searchParams.delete("section");
        url.searchParams.delete("filter");
      }
    }
    window.history.pushState(window.history.state, "", url);
  }, []);

  const handleSelectTool = useCallback((tool: PracticeTool) => {
    setPracticeTool(tool);
    const url = new URL(window.location.href);
    url.searchParams.delete("attempt");
    url.searchParams.delete("question");
    url.searchParams.delete("view");
    url.searchParams.set("tool", tool);
    window.history.pushState(window.history.state, "", url);
  }, []);

  useEffect(() => {
    const onPopState = () => {
      const params = new URLSearchParams(window.location.search);
      const view = params.get("view");
      const matched = tabs.find((tab) => tab === view);
      const nextTab = matched && clientTabs.has(matched) ? matched : "practice";
      setCurrentTab(nextTab);
      const tool = params.get("tool");
      if (tool === "ai" || tool === "drills" || tool === "premade") {
        setPracticeTool(tool);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [tabs]);

  const handleTabClick = (event: MouseEvent<HTMLAnchorElement>, tab: CourseTab) => {
    if (!clientTabs.has(tab)) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    navigateTab(tab);
  };

  const handleViewBuild = useCallback(() => {
    navigateTab("practice", "ai");
    requestAnimationFrame(() => {
      document.getElementById("ai-exams-drafts")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, [navigateTab]);

  return (
    <CourseBuildProvider course={course} signedIn={signedIn}>
      <nav aria-label="Course navigation" className="course-nav">
        {tabs.map((tab) => (
          <a
            key={tab}
            href={tabLink(tab)}
            aria-current={currentTab === tab ? "page" : undefined}
            onClick={(event) => handleTabClick(event, tab)}
          >
            {tab === "ask" ? "Tutor" : tab}
          </a>
        ))}
      </nav>

      <CourseBuildBanner onViewBuild={handleViewBuild} />

      {signedIn ? (
        <>
          <GuestMerge />
          {offlineHealthExams && (
            <p className="notice" role="status" style={{ marginTop: "1rem" }}>
              Health Module practice finals will appear here when their source PDFs finish importing.
            </p>
          )}
          <CourseWorkspace
            customOnly={customOnly}
            course={course}
            view={currentTab}
            documents={documents}
            objectives={objectives}
            versions={versions}
            format={format}
            versionActivity={versionActivity}
            open={open}
            expired={expired}
            activityUnavailable={activityUnavailable}
            calculationTopics={calculationTopics}
            practiceTool={practiceTool}
            onSelectTool={handleSelectTool}
          />
        </>
      ) : (
        <>
          {offlineHealthExams && (
            <p className="notice" role="status" style={{ marginTop: "1rem" }}>
              Health Module practice finals will appear here when their source PDFs finish importing.
            </p>
          )}
          {currentTab === "materials" ? (
            <Materials course={course} documents={documents} />
          ) : (
            <GuestPractice
              documents={documents}
              course={course}
              customOnly={customOnly}
              examDetails={format.versions}
              revisions={revisions}
              drillableIds={drillableIds}
              calculationDocuments={calculationDocuments}
              objectives={guestObjectives}
              historicalObjectives={historicalObjectives}
              hasPremade={versions.length > 0}
              practicePdf={practicePdf}
              formulaPages={format.formulaPages}
              suggestedMinutes={format.suggestedMinutes}
              pointsPerQuestion={format.pointsPerQuestion}
              initialSection={
                currentTab === "review"
                  ? "review"
                  : practiceTool
              }
              controlledView={currentTab === "review" ? "review" : "practice"}
              controlledTool={practiceTool}
              onSelectTool={handleSelectTool}
            />
          )}
        </>
      )}
    </CourseBuildProvider>
  );
}
