"use client";

import { useMemo, useState, type ReactNode } from "react";
import { ChevronDown, FileText, Search, X } from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import type { DocumentSummary } from "@/lib/finals/types";
import {
  filterObjectives,
  groupAndSortObjectives,
  resolveObjectiveSources,
  type ObjectiveCoverageItem,
  type ObjectiveSortMode,
  type ObjectiveSourceChip,
  type ObjectiveStatusFilter,
} from "@/lib/finals/objective-sources";

function ObjectiveSourceChips({ chips }: { chips: ObjectiveSourceChip[] }) {
  const [expanded, setExpanded] = useState(false);

  if (!chips.length) return null;

  const limit = 2;
  const collapsible = chips.length > limit;
  const visible = collapsible && !expanded ? chips.slice(0, limit) : chips;
  const hiddenCount = chips.length - limit;

  return (
    <div className="objective-source-chips" role="group" aria-label="Source PDF pages">
      {visible.map((chip) => (
        <a
          key={chip.key}
          className="objective-source-chip"
          href={chip.href}
          target="_blank"
          rel="noreferrer"
          aria-label={chip.ariaLabel}
          title={chip.ariaLabel}
        >
          {chip.showIcon && <FileText size={14} aria-hidden="true" />}
          <span>{chip.label}</span>
        </a>
      ))}
      {collapsible && (
        <button
          type="button"
          className="objective-source-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? "Show fewer" : `+${hiddenCount} more`}
        </button>
      )}
    </div>
  );
}

export function ObjectivesPanel({
  course,
  objectives,
  documents,
  hasPreset,
  busy,
  onPractice,
  headerAction,
  titleId,
}: {
  course: string;
  objectives: ObjectiveCoverageItem[];
  documents: DocumentSummary[];
  hasPreset: boolean;
  busy: boolean;
  onPractice: (objectiveId: string) => void;
  headerAction?: ReactNode;
  titleId: string;
}) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ObjectiveStatusFilter>("all");
  const [sortBy, setSortBy] = useState<ObjectiveSortMode>("lecture");
  const [openOverrides, setOpenOverrides] = useState<{
    key: string;
    map: Record<string, boolean>;
  }>({ key: "", map: {} });

  const hasHighPriority = useMemo(
    () => objectives.some((item) => Boolean(item.coveragePriority)),
    [objectives],
  );
  const effectiveStatus: ObjectiveStatusFilter =
    statusFilter === "high-priority" && !hasHighPriority ? "all" : statusFilter;

  const practicedCount = useMemo(
    () => objectives.filter((item) => item.answered > 0).length,
    [objectives],
  );

  const filtered = useMemo(
    () => filterObjectives(objectives, query, effectiveStatus),
    [objectives, query, effectiveStatus],
  );

  const groups = useMemo(
    () => groupAndSortObjectives(objectives, filtered, sortBy),
    [objectives, filtered, sortBy],
  );

  const trimmedQuery = query.trim();
  const hasActiveFilter = trimmedQuery.length > 0 || effectiveStatus !== "all";
  const filterKey = `${trimmedQuery}::${effectiveStatus}`;
  const activeMap = openOverrides.key === filterKey ? openOverrides.map : {};

  function isTopicOpen(topic: string, index: number): boolean {
    if (topic in activeMap) return activeMap[topic];
    return hasActiveFilter ? true : index === 0;
  }

  function toggleTopic(topic: string, index: number) {
    const nextOpen = !isTopicOpen(topic, index);
    setOpenOverrides({
      key: filterKey,
      map: { ...activeMap, [topic]: nextOpen },
    });
  }

  const allExpanded =
    groups.length > 0 && groups.every((group, index) => isTopicOpen(group.topic, index));

  function toggleAllTopics() {
    const targetOpen = !allExpanded;
    const nextMap: Record<string, boolean> = {};
    for (const group of groups) {
      nextMap[group.topic] = targetOpen;
    }
    setOpenOverrides({ key: filterKey, map: nextMap });
  }

  function resetFilters() {
    setQuery("");
    setStatusFilter("all");
    setSortBy("lecture");
    setOpenOverrides({ key: "", map: {} });
  }

  const filterOptions: { value: ObjectiveStatusFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "needs-review", label: "Needs review" },
    { value: "unpracticed", label: "Unpracticed" },
    ...(hasHighPriority ? [{ value: "high-priority" as const, label: "High priority" }] : []),
  ];

  return (
    <section className="panel" aria-labelledby={titleId}>
      <div className="panel-split">
        <div>
          <h2 id={titleId}>Objective coverage</h2>
          <p>
            {practicedCount} of {objectives.length} objectives practiced
          </p>
        </div>
        {headerAction}
      </div>

      {objectives.length > 0 && (
        <div className="objectives-toolbar">
          <div className="objectives-search">
            <Search size={16} className="objectives-search-icon" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search objectives or IDs..."
              aria-label="Search objectives or IDs"
            />
            {query && (
              <button
                type="button"
                className="objectives-search-clear"
                aria-label="Clear objective search"
                onClick={() => setQuery("")}
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="filter-chips objectives-filter-chips" role="group" aria-label="Filter objectives">
            {filterOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className="filter-chip"
                aria-pressed={effectiveStatus === option.value}
                onClick={() => setStatusFilter(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>

          <div className="objectives-utility-row">
            <label className="objectives-sort">
              <span>Sort:</span>
              <select
                aria-label="Sort objectives"
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value as ObjectiveSortMode)}
              >
                <option value="lecture">Lecture order</option>
                <option value="accuracy">Lowest accuracy</option>
                <option value="practiced">Least practiced</option>
              </select>
            </label>
            {groups.length > 0 && (
              <button
                type="button"
                className="objectives-toggle-all"
                onClick={toggleAllTopics}
              >
                {allExpanded ? "Collapse all" : "Expand all"}
              </button>
            )}
          </div>
        </div>
      )}

      {!groups.length && (
        <div className="empty">
          <h3>{objectives.length ? "No matching objectives" : "No objectives available"}</h3>
          <p>
            {objectives.length
              ? "Try a different keyword or reset your filters to view all objectives."
              : "Current course objectives will appear here when available."}
          </p>
          {objectives.length > 0 && (
            <button
              type="button"
              className="button secondary small"
              onClick={resetFilters}
            >
              Reset filters
            </button>
          )}
        </div>
      )}

      <div>
        {groups.map((group, index) => {
          const open = isTopicOpen(group.topic, index);
          return (
            <details className="topic-accordion" key={group.topic} open={open}>
              <summary
                className="accordion-summary"
                onClick={(event) => {
                  event.preventDefault();
                  toggleTopic(group.topic, index);
                }}
              >
                <div className="accordion-summary-main">
                  <div className="accordion-summary-top">
                    <strong>{group.topic}</strong>
                    <span className="count">
                      {group.practiced}/{group.total} practiced
                    </span>
                  </div>
                  <div className="progress-track" aria-hidden="true">
                    <div className="progress-fill good" style={{ width: `${group.pct}%` }} />
                  </div>
                </div>
                <ChevronDown size={17} className="accordion-chevron" aria-hidden="true" />
              </summary>
              <ul className="content-list" style={{ marginTop: 0, paddingBottom: ".5rem" }}>
                {group.items.map((item) => {
                  const sourceChips = resolveObjectiveSources(course, item, documents);
                  const canDrill = hasPreset && item.drillAvailable;
                  const aiBuilderHref =
                    courseLink(course) +
                    "?view=practice&tool=ai&objective=" +
                    encodeURIComponent(item.id);

                  return (
                    <li className="objective-row" key={item.id}>
                      <div className="objective-row-header">
                        <strong>{item.title}</strong>
                        <p className="objective-row-meta">
                          <span>
                            {item.id} ·{" "}
                            {item.answered
                              ? `${item.correct}/${item.answered} correct`
                              : "Not practiced yet"}
                          </span>
                          {item.coveragePriority && (
                            <span className="status-tag flagged">High priority</span>
                          )}
                        </p>
                      </div>
                      <div className="objective-row-footer">
                        <ObjectiveSourceChips chips={sourceChips} />
                        <div className="objective-row-action">
                          {canDrill ? (
                            <button
                              className="button secondary small"
                              type="button"
                              disabled={busy}
                              onClick={() => onPractice(item.id)}
                            >
                              Practice
                            </button>
                          ) : (
                            <a className="button secondary small" href={aiBuilderHref}>
                              Build AI exam
                            </a>
                          )}
                        </div>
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
