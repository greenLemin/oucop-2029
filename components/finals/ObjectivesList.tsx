"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import {
  filterObjectives,
  objectiveAccuracy,
  objectiveStatus,
  summarizeLecture,
  summarizeObjectives,
  type ObjectiveCoverageItem,
  type ObjectiveFilter,
  type ObjectiveStatus,
} from "@/lib/finals/objectives-mastery";

type ObjectivesListProps = {
  coverage: ObjectiveCoverageItem[];
  titleId?: string;
  studyPlanHref?: string;
  canPractice?: boolean;
  practiceBusy?: boolean;
  onPractice: (objectiveId: string) => void;
};

const STATUS_DISPLAY: Record<ObjectiveStatus, { label: string; className: string }> = {
  mastered: { label: "Mastered", className: "status-tag correct" },
  caution: { label: "Needs review", className: "status-tag missed" },
  danger: { label: "Needs review", className: "status-tag danger" },
  unpracticed: { label: "Unpracticed", className: "status-tag" },
};

function emptyCopy(filter: ObjectiveFilter, hasCoverage: boolean) {
  if (!hasCoverage) {
    return {
      title: "No objectives available",
      body: "Current course objectives will appear here when available.",
    };
  }
  if (filter === "needs-review") {
    return {
      title: "No objectives need review",
      body: "Practiced objectives below 80% accuracy will appear here.",
    };
  }
  if (filter === "unpracticed") {
    return {
      title: "All objectives practiced",
      body: "Choose All to see your progress.",
    };
  }
  if (filter === "high-priority") {
    return {
      title: "No high-priority objectives",
      body: "Choose All to see every course objective.",
    };
  }
  return {
    title: "No objectives available",
    body: "Current course objectives will appear here when available.",
  };
}

export function ObjectivesList({
  coverage,
  titleId = "objectives-title",
  studyPlanHref,
  canPractice = true,
  practiceBusy = false,
  onPractice,
}: ObjectivesListProps) {
  const [filter, setFilter] = useState<ObjectiveFilter>("all");
  const summary = summarizeObjectives(coverage);
  const activeFilter: ObjectiveFilter =
    filter === "high-priority" && summary.highPriority === 0 ? "all" : filter;
  const shown = filterObjectives(coverage, activeFilter);
  const topics = [...new Set(shown.map((item) => item.topic))];
  const empty = emptyCopy(activeFilter, coverage.length > 0);

  return (
    <section className="panel" aria-labelledby={titleId}>
      <div className="panel-split">
        <div>
          <h2 id={titleId}>Objective coverage</h2>
          <p className="objectives-summary">
            <span>
              {summary.practiced} of {summary.total} objectives practiced
            </span>
            <span className="objectives-sep" aria-hidden="true">
              ·
            </span>
            <span>
              {summary.accuracy !== null ? `${summary.accuracy}% overall accuracy` : "No attempts"}
            </span>
            <span className="objectives-sep" aria-hidden="true">
              ·
            </span>
            <span className={summary.needsReview > 0 ? "objectives-needs-review" : undefined}>
              {summary.needsReview} {summary.needsReview === 1 ? "needs review" : "need review"}
            </span>
          </p>
        </div>
        {studyPlanHref && (
          <a className="button secondary small" href={studyPlanHref}>
            Study plan
          </a>
        )}
      </div>

      <div className="filter-chips" role="group" aria-label="Filter objectives">
        <button
          type="button"
          className="filter-chip"
          aria-pressed={activeFilter === "all"}
          onClick={() => setFilter("all")}
        >
          All
        </button>
        <button
          type="button"
          className="filter-chip"
          aria-pressed={activeFilter === "needs-review"}
          onClick={() => setFilter("needs-review")}
        >
          Needs review · {summary.needsReview}
        </button>
        <button
          type="button"
          className="filter-chip"
          aria-pressed={activeFilter === "unpracticed"}
          onClick={() => setFilter("unpracticed")}
        >
          Unpracticed · {summary.unpracticed}
        </button>
        {summary.highPriority > 0 && (
          <button
            type="button"
            className="filter-chip"
            aria-pressed={activeFilter === "high-priority"}
            onClick={() => setFilter("high-priority")}
          >
            High priority · {summary.highPriority}
          </button>
        )}
      </div>

      {!topics.length && (
        <div className="empty">
          <h3>{empty.title}</h3>
          <p>{empty.body}</p>
          {coverage.length > 0 && activeFilter !== "all" && (
            <button
              type="button"
              className="button secondary small"
              onClick={() => setFilter("all")}
            >
              Show all objectives
            </button>
          )}
        </div>
      )}

      <div>
        {topics.map((topic, index) => {
          const groupItems = shown.filter((item) => item.topic === topic);
          const lecture = summarizeLecture(groupItems);
          const metricLabel =
            lecture.accuracy !== null
              ? `${lecture.practiced}/${lecture.total} practiced · ${lecture.accuracy}% accuracy`
              : `${lecture.practiced}/${lecture.total} practiced · No attempts`;
          const progressText =
            lecture.accuracy !== null
              ? `${lecture.practiced} of ${lecture.total} practiced, ${lecture.accuracy}% accuracy: ${lecture.mastered} mastered, ${lecture.caution + lecture.danger} need review, ${lecture.unpracticed} unpracticed`
              : `0 of ${lecture.total} practiced, no attempts`;

          return (
            <details className="topic-accordion" key={topic} open={index === 0}>
              <summary className="accordion-summary">
                <div className="accordion-summary-main">
                  <div className="accordion-summary-top">
                    <strong>{topic}</strong>
                    <span className="count objectives-lecture-count">{metricLabel}</span>
                  </div>
                  <div
                    className="progress-track segmented"
                    role="progressbar"
                    aria-label={`${topic} mastery breakdown`}
                    aria-valuenow={lecture.accuracy ?? 0}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuetext={progressText}
                  >
                    {lecture.mastered > 0 && (
                      <div
                        className="progress-fill good"
                        style={{ width: `${lecture.segments.masteredPct}%` }}
                        title={`${lecture.mastered} mastered (80% or higher)`}
                      />
                    )}
                    {lecture.caution > 0 && (
                      <div
                        className="progress-fill caution"
                        style={{ width: `${lecture.segments.cautionPct}%` }}
                        title={`${lecture.caution} caution (60% to 79%)`}
                      />
                    )}
                    {lecture.danger > 0 && (
                      <div
                        className="progress-fill danger"
                        style={{ width: `${lecture.segments.dangerPct}%` }}
                        title={`${lecture.danger} below 60%`}
                      />
                    )}
                  </div>
                </div>
                <ChevronDown size={17} className="accordion-chevron" aria-hidden="true" />
              </summary>

              <ul className="content-list" style={{ marginTop: 0, paddingBottom: ".5rem" }}>
                {groupItems.map((item) => {
                  const pct = objectiveAccuracy(item);
                  const status = objectiveStatus(item);
                  const badge = STATUS_DISPLAY[status];
                  return (
                    <li className="content-row objective-row" key={item.id}>
                      <div>
                        <strong>{item.title}</strong>
                        <div className="objective-row-meta">
                          <span>
                            {item.id} ·{" "}
                            {item.answered ? `${item.correct}/${item.answered} correct` : "Not practiced yet"}
                          </span>
                          {item.coveragePriority && (
                            <span className="status-tag priority">High priority</span>
                          )}
                        </div>
                      </div>
                      <div className="objective-row-actions">
                        {pct !== null && (
                          <span className="objective-accuracy">{pct}%</span>
                        )}
                        <span className={badge.className}>{badge.label}</span>
                        {canPractice && item.drillAvailable && (
                          <button
                            className="button secondary small"
                            type="button"
                            disabled={practiceBusy}
                            onClick={() => onPractice(item.id)}
                          >
                            Practice
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </details>
          );
        })}
      </div>
    </section>
  );
}
