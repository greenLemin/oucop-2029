"use client";

import { useId, useMemo, useState } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { courseLink } from "@/lib/finals/links";
import {
  accuracyTone,
  buildTopicGroups,
  objectiveAccuracy,
  objectiveStatus,
  statusLabel,
  summarizeCourseMastery,
  type AccuracyTone,
  type ObjectiveFilter,
  type ObjectiveMasteryItem,
} from "@/lib/finals/objectives-mastery";
import styles from "./ObjectivesMatrix.module.css";

export type ObjectivesMatrixProps = {
  course: string;
  items: ObjectiveMasteryItem[];
  canPracticeDrill: boolean;
  busy?: boolean;
  customOnly?: boolean;
  showStudyPlan?: boolean;
  onOpenStudyDesk?: () => void;
  headingId?: string;
  onPractice: (objectiveId: string) => void;
};

function barLabelToneClass(tone: AccuracyTone): string {
  if (tone === "good") return styles.barLabelGood;
  if (tone === "caution") return styles.barLabelCaution;
  if (tone === "danger") return styles.barLabelDanger;
  return styles.barLabelNeutral;
}

function fillToneClass(tone: AccuracyTone): string {
  if (tone === "good") return styles.fillGood;
  if (tone === "caution") return styles.fillCaution;
  if (tone === "danger") return styles.fillDanger;
  return styles.fillNeutral;
}

function badgeToneClass(tone: AccuracyTone): string {
  if (tone === "good") return styles.badgeGood;
  if (tone === "caution") return styles.badgeCaution;
  if (tone === "danger") return styles.badgeDanger;
  return styles.badgeNeutral;
}

export function ObjectivesMatrix({
  course,
  items,
  canPracticeDrill,
  busy = false,
  customOnly = false,
  showStudyPlan = false,
  onOpenStudyDesk,
  headingId,
  onPractice,
}: ObjectivesMatrixProps) {
  const baseId = useId();
  const titleId = headingId ?? `${baseId}-title`;
  const [activeFilter, setActiveFilter] = useState<ObjectiveFilter>("all");
  const [query, setQuery] = useState("");
  const [manualExpanded, setManualExpanded] = useState<Record<string, boolean>>(
    {},
  );
  const [filteredCollapsed, setFilteredCollapsed] = useState<
    Record<string, boolean>
  >({});

  const summary = useMemo(() => summarizeCourseMastery(items), [items]);
  const groups = useMemo(
    () => buildTopicGroups(items, activeFilter, query),
    [items, activeFilter, query],
  );

  const hasSearch = query.trim().length > 0;
  const hasActiveFilters = activeFilter !== "all" || hasSearch;
  const tutorView = customOnly ? "ask" : "tutor";
  const coursePath = courseLink(course);

  const filterChips: {
    value: ObjectiveFilter;
    label: string;
    count: number;
  }[] = [
    { value: "all", label: "All", count: summary.total },
    {
      value: "needs-review",
      label: "Needs review",
      count: summary.needsReview,
    },
    { value: "unpracticed", label: "Unpracticed", count: summary.unpracticed },
    { value: "mastered", label: "Mastered", count: summary.mastered },
  ];

  function handleFilterChange(next: ObjectiveFilter) {
    if (next === activeFilter) return;
    setActiveFilter(next);
    setFilteredCollapsed({});
  }

  function handleQueryChange(next: string) {
    setQuery(next);
    setFilteredCollapsed({});
  }

  function toggleTopic(topic: string, currentlyOpen: boolean) {
    if (hasActiveFilters) {
      setFilteredCollapsed((current) => ({
        ...current,
        [topic]: currentlyOpen,
      }));
    } else {
      setManualExpanded((current) => ({ ...current, [topic]: !currentlyOpen }));
    }
  }

  function resetFilters() {
    setActiveFilter("all");
    setQuery("");
    setFilteredCollapsed({});
  }

  return (
    <section className={styles.panel} aria-labelledby={titleId}>
      <div className={styles.header}>
        <div className={styles.headerMain}>
          <h2 id={titleId} className={styles.heading}>
            Objective mastery
          </h2>
          <p className={styles.summary}>
            <span>
              <span className={styles.summaryValue}>
                {summary.practiced}/{summary.total}
              </span>{" "}
              practiced
            </span>
            <span className={styles.summarySep} aria-hidden="true">
              ·
            </span>
            <span>
              <span className={styles.summaryValue}>{summary.mastered}</span>{" "}
              mastered
            </span>
            <span className={styles.summarySep} aria-hidden="true">
              ·
            </span>
            <span>
              <span className={styles.summaryValue}>
                {summary.overallAccuracy !== null
                  ? `${summary.overallAccuracy}%`
                  : "—"}
              </span>{" "}
              overall accuracy
            </span>
          </p>
        </div>
        {showStudyPlan && (
          <a
            className={styles.studyPlanLink}
            href={`${coursePath}?view=review&section=desk`}
            onClick={(event) => {
              if (
                !onOpenStudyDesk ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey ||
                event.button !== 0
              )
                return;
              event.preventDefault();
              onOpenStudyDesk();
            }}
          >
            Study plan
          </a>
        )}
      </div>

      <div className={styles.toolbar}>
        <div
          className={styles.filters}
          role="group"
          aria-label="Filter objectives"
        >
          {filterChips.map((chip) => (
            <button
              key={chip.value}
              type="button"
              className={styles.filterChip}
              aria-pressed={activeFilter === chip.value}
              onClick={() => handleFilterChange(chip.value)}
            >
              {chip.label} · {chip.count}
            </button>
          ))}
        </div>

        <div className={styles.searchWrap}>
          <Search size={15} className={styles.searchIcon} aria-hidden="true" />
          <input
            type="search"
            className={styles.searchInput}
            value={query}
            onChange={(event) => handleQueryChange(event.target.value)}
            placeholder="Search objectives or lectures…"
            aria-label="Search objectives or lectures"
          />
          {hasSearch && (
            <button
              type="button"
              className={styles.searchClear}
              aria-label="Clear objective search"
              onClick={() => handleQueryChange("")}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {!items.length ? (
        <div className={styles.emptyState}>
          <h3 className={styles.emptyTitle}>No objectives available</h3>
          <p className={styles.emptyBody}>
            Current course objectives will appear here when available.
          </p>
        </div>
      ) : !groups.length ? (
        <div className={styles.emptyState}>
          <h3 className={styles.emptyTitle}>No matching objectives</h3>
          <p className={styles.emptyBody}>
            No course objectives match the current filter and search. Reset
            filters to view all {summary.total} objectives.
          </p>
          {hasActiveFilters && (
            <div className={styles.emptyAction}>
              <button
                type="button"
                className="button secondary small"
                onClick={resetFilters}
              >
                Reset filters
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className={styles.groups}>
          {groups.map((group, index) => {
            const isOpen = hasActiveFilters
              ? filteredCollapsed[group.topic] !== true
              : (manualExpanded[group.topic] ?? index === 0);
            const contentId = `${baseId}-topic-${index}`;
            const accuracyText =
              group.accuracyPct !== null
                ? `${group.accuracyPct}% accuracy`
                : "Not practiced";

            return (
              <div className={styles.topicGroup} key={group.topic}>
                <button
                  type="button"
                  className={styles.topicTrigger}
                  aria-expanded={isOpen}
                  aria-controls={contentId}
                  onClick={() => toggleTopic(group.topic, isOpen)}
                >
                  <span className={styles.topicTitleWrap}>
                    <ChevronRight
                      size={16}
                      className={`${styles.chevron} ${isOpen ? styles.chevronOpen : ""}`}
                      aria-hidden="true"
                    />
                    <span className={styles.topicTitleContent}>
                      <span className={styles.topicTitle}>{group.topic}</span>
                      {hasActiveFilters && (
                        <span className={styles.matchCount}>
                          {group.visibleItems.length} of {group.totalCount}{" "}
                          shown
                        </span>
                      )}
                    </span>
                  </span>

                  <span className={styles.bars}>
                    <span className={styles.barRow}>
                      <span className={styles.barLabel}>
                        {group.practicedCount}/{group.totalCount} practiced
                      </span>
                      <span className={styles.track} aria-hidden="true">
                        <span
                          className={`${styles.fill} ${styles.fillCoverage}`}
                          style={{
                            width: `${group.coveragePct}%`,
                            display: "block",
                          }}
                        />
                      </span>
                    </span>
                    <span className={styles.barRow}>
                      <span
                        className={`${styles.barLabel} ${barLabelToneClass(group.accuracyTone)}`}
                      >
                        {accuracyText}
                      </span>
                      <span className={styles.track} aria-hidden="true">
                        <span
                          className={`${styles.fill} ${fillToneClass(group.accuracyTone)}`}
                          style={{
                            width: `${group.accuracyPct ?? 0}%`,
                            display: "block",
                          }}
                        />
                      </span>
                    </span>
                  </span>
                </button>

                {isOpen && (
                  <ul id={contentId} className={styles.objectiveList}>
                    {group.visibleItems.map((item) => {
                      const accuracy = objectiveAccuracy(item);
                      const status = objectiveStatus(item);
                      const tone = accuracyTone(accuracy);
                      const badgeText =
                        accuracy !== null
                          ? `${statusLabel(status)} · ${accuracy}%`
                          : statusLabel(status);
                      const showDrill = canPracticeDrill && item.drillAvailable;
                      const encodedId = encodeURIComponent(item.id);
                      const aiHref = `${coursePath}?tool=ai&objective=${encodedId}`;
                      const tutorHref = `${coursePath}?view=${tutorView}&objective=${encodedId}`;

                      return (
                        <li className={styles.objectiveRow} key={item.id}>
                          <div className={styles.objectiveMain}>
                            <p className={styles.objectiveTitle}>
                              {item.title}
                            </p>
                            <div className={styles.objectiveMeta}>
                              <span className={styles.objectiveId}>
                                {item.id}
                              </span>
                              <span
                                className={styles.summarySep}
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              <span>
                                {item.correct}/{item.answered} correct
                              </span>
                              <span
                                className={`${styles.statusBadge} ${badgeToneClass(tone)}`}
                              >
                                {badgeText}
                              </span>
                            </div>
                          </div>

                          <div className={styles.actions}>
                            {showDrill && (
                              <button
                                type="button"
                                className={styles.practiceButton}
                                disabled={busy}
                                onClick={() => onPractice(item.id)}
                              >
                                Practice
                              </button>
                            )}
                            <a className={styles.secondaryAction} href={aiHref}>
                              Build AI exam
                            </a>
                            <a
                              className={styles.secondaryAction}
                              href={tutorHref}
                            >
                              Ask Tutor
                            </a>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
