"use client";

import { useId, useState } from "react";
import { ArrowDown, ArrowUp, Minus, X } from "lucide-react";
import type { AttemptTrend, AttemptTrendPoint } from "@/lib/finals/types";
import styles from "./ReviewNavigation.module.css";

export type ModeFilter = "all" | "exam" | "study";

const VIEW_W = 600;
const VIEW_H = 156;
const PLOT_LEFT = 46;
const PLOT_RIGHT = 584;
const PLOT_TOP = 16;
const PLOT_BOTTOM = 124;
const PLOT_HEIGHT = PLOT_BOTTOM - PLOT_TOP;
const GRID_LEVELS = [100, 70, 50, 0] as const;

function shortDate(time: number): string {
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function yForPercent(percent: number): number {
  const clamped = Math.max(0, Math.min(100, percent));
  return Number((PLOT_TOP + ((100 - clamped) / 100) * PLOT_HEIGHT).toFixed(2));
}

function xForIndex(index: number, count: number): number {
  if (count <= 1) return (PLOT_LEFT + PLOT_RIGHT) / 2;
  const span = PLOT_RIGHT - PLOT_LEFT;
  return Number((PLOT_LEFT + (index / (count - 1)) * span).toFixed(2));
}

function buildAccessibleSummary(trend: AttemptTrend): string {
  const { points, summary } = trend;
  const first = points[0];
  const last = points[points.length - 1];
  const parts: string[] = [
    `Performance trend across ${points.length} recent submitted attempts.`,
  ];
  if (summary.overallPercent !== null) {
    parts.push(`Overall accuracy ${summary.overallPercent}%.`);
  }
  if (summary.recentFivePercent !== null) {
    const deltaLabel =
      summary.recentFiveDelta === null
        ? ""
        : summary.recentFiveDelta > 0
          ? `, up ${summary.recentFiveDelta} percentage points versus overall`
          : summary.recentFiveDelta < 0
            ? `, down ${Math.abs(summary.recentFiveDelta)} percentage points versus overall`
            : ", unchanged versus overall";
    parts.push(`Last 5 attempts accuracy ${summary.recentFivePercent}%${deltaLabel}.`);
  }
  const examPart =
    summary.examCount > 0 && summary.examPercent !== null
      ? `Exam ${summary.examPercent}% across ${summary.examCount} ${summary.examCount === 1 ? "session" : "sessions"}`
      : "No submitted Exam sessions";
  const studyPart =
    summary.studyCount > 0 && summary.studyPercent !== null
      ? `Study ${summary.studyPercent}% across ${summary.studyCount} ${summary.studyCount === 1 ? "session" : "sessions"}`
      : "No submitted Study sessions";
  parts.push(`${examPart}; ${studyPart}.`);
  if (first && last) {
    parts.push(
      `Earliest plotted attempt: ${first.title} (${first.percent}% on ${shortDate(first.submittedAt)}). Latest plotted attempt: ${last.title} (${last.percent}% on ${shortDate(last.submittedAt)}).`,
    );
  }
  return parts.join(" ");
}

function tooltipAlignClass(x: number): string {
  const pct = (x / VIEW_W) * 100;
  if (pct < 24) return styles.tooltipLeft;
  if (pct > 76) return styles.tooltipRight;
  return styles.tooltipCenter;
}

export function ReviewTrendStrip({
  trend,
  modeFilter,
  onModeFilterChange,
}: {
  trend: AttemptTrend;
  modeFilter: ModeFilter;
  onModeFilterChange: (next: ModeFilter) => void;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const summaryId = useId();
  const { points, summary } = trend;

  if (points.length < 2) {
    return (
      <div className={styles.trendEmpty} role="status">
        Complete two submitted sessions to unlock the score trend chart.
      </div>
    );
  }

  const coords = points.map((point, index) => ({
    point,
    x: xForIndex(index, points.length),
    y: yForPercent(point.percent),
  }));
  const polylinePoints = coords.map((item) => `${item.x},${item.y}`).join(" ");
  const activeCoord =
    activeIndex !== null && activeIndex >= 0 && activeIndex < coords.length
      ? coords[activeIndex]
      : null;

  const firstCoord = coords[0];
  const lastCoord = coords[coords.length - 1];
  const midIndex = Math.floor((coords.length - 1) / 2);
  const midCoord = coords.length >= 3 && midIndex > 0 && midIndex < coords.length - 1 ? coords[midIndex] : null;
  const firstDate = shortDate(firstCoord.point.submittedAt);
  const lastDate = shortDate(lastCoord.point.submittedAt);
  const midDate = midCoord ? shortDate(midCoord.point.submittedAt) : null;
  const showMidDate = Boolean(midDate && midDate !== firstDate && midDate !== lastDate);
  const showLastDate = lastDate !== firstDate;

  const delta = summary.recentFiveDelta;
  const deltaTone =
    delta === null || delta === 0
      ? styles.deltaNeutral
      : delta > 0
        ? styles.deltaGood
        : styles.deltaDanger;
  const deltaText =
    delta === null ? null : delta > 0 ? `+${delta}%` : delta < 0 ? `${delta}%` : "0%";
  const deltaAriaLabel =
    delta === null
      ? undefined
      : delta > 0
        ? `Up ${delta} percentage points compared to overall`
        : delta < 0
          ? `Down ${Math.abs(delta)} percentage points compared to overall`
          : "Unchanged compared to overall";

  const accessibleSummary = buildAccessibleSummary(trend);
  const chartAriaLabel = `Performance trend line chart across ${points.length} submitted attempts from ${firstDate} to ${lastDate}`;

  const toggleMode = (target: "exam" | "study") => {
    onModeFilterChange(modeFilter === target ? "all" : target);
  };

  const renderPointLabel = (point: AttemptTrendPoint) => {
    const modeLabel = point.mode === "exam" ? "Exam" : "Study";
    return `${point.title} · ${modeLabel} · ${point.percent}% (${point.score}/${point.total} correct, ${shortDate(point.submittedAt)})`;
  };

  return (
    <div className={styles.trendStrip} aria-label="Performance trend">
      <div className={styles.trendChartCol}>
        <div className={styles.trendHeader}>
          <span className={styles.trendCaption}>
            Performance trend · Last {points.length} submitted attempts
          </span>
          <div className={styles.trendLegend} aria-hidden="true">
            <span className={styles.legendItem}>
              <span className={styles.markerExam} />
              Exam
            </span>
            <span className={styles.legendItem}>
              <span className={styles.markerStudy} />
              Study
            </span>
          </div>
        </div>

        <div className={styles.trendChartWrap}>
          <svg
            className={styles.trendSvg}
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            role="img"
            aria-label={chartAriaLabel}
            aria-describedby={summaryId}
          >
            {GRID_LEVELS.map((level) => {
              const y = yForPercent(level);
              return (
                <g key={level}>
                  <line
                    className={styles.gridLine}
                    x1={PLOT_LEFT}
                    x2={PLOT_RIGHT}
                    y1={y}
                    y2={y}
                  />
                  <text
                    className={styles.axisLabel}
                    x={PLOT_LEFT - 8}
                    y={y}
                    textAnchor="end"
                    dominantBaseline="middle"
                  >
                    {level}%
                  </text>
                </g>
              );
            })}

            <polyline className={styles.trendLine} points={polylinePoints} />

            {coords.map(({ point, x, y }, index) => {
              const isActive = activeIndex === index;
              const isExam = point.mode === "exam";
              return (
                <g
                  key={point.id}
                  className={styles.trendPoint}
                  tabIndex={0}
                  role="button"
                  aria-label={renderPointLabel(point)}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseLeave={() => setActiveIndex((current) => (current === index ? null : current))}
                  onFocus={() => setActiveIndex(index)}
                  onBlur={() => setActiveIndex((current) => (current === index ? null : current))}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setActiveIndex(null);
                      event.currentTarget.blur();
                    }
                  }}
                >
                  <circle className={styles.hitTarget} cx={x} cy={y} r={12} />
                  {isActive && <circle className={styles.activeHalo} cx={x} cy={y} r={8} />}
                  <circle
                    className={isExam ? styles.pointExam : styles.pointStudy}
                    cx={x}
                    cy={y}
                    r={isActive ? 5.25 : 4.25}
                  />
                </g>
              );
            })}

            <text className={styles.axisLabel} x={PLOT_LEFT} y={VIEW_H - 10} textAnchor="start">
              {firstDate}
            </text>
            {showMidDate && midCoord && (
              <text className={styles.axisLabel} x={midCoord.x} y={VIEW_H - 10} textAnchor="middle">
                {midDate}
              </text>
            )}
            {showLastDate && (
              <text className={styles.axisLabel} x={PLOT_RIGHT} y={VIEW_H - 10} textAnchor="end">
                {lastDate}
              </text>
            )}
          </svg>

          {activeCoord && (
            <div
              className={`${styles.trendTooltip} ${tooltipAlignClass(activeCoord.x)} ${activeCoord.point.percent >= 65 ? styles.tooltipBelow : ""}`}
              style={{
                left: `${(activeCoord.x / VIEW_W) * 100}%`,
                top: `${
                  activeCoord.point.percent >= 65
                    ? Math.min(88, (activeCoord.y / VIEW_H) * 100 + 10)
                    : Math.max(8, (activeCoord.y / VIEW_H) * 100 - 10)
                }%`,
              }}
              aria-hidden="true"
            >
              <strong>{activeCoord.point.title}</strong>
              <span>
                {" · "}
                {activeCoord.point.mode === "exam" ? "Exam" : "Study"}
                {" · "}
                {activeCoord.point.percent}% ({activeCoord.point.score}/{activeCoord.point.total})
              </span>
            </div>
          )}
        </div>

        <p id={summaryId} className="sr-only">
          {accessibleSummary}
        </p>
      </div>

      <div className={styles.trendSummaryCol}>
        <div className={styles.trendMetrics}>
          <div className={styles.metricBlock}>
            <span className={styles.metricLabel}>Overall</span>
            <span className={styles.metricValue}>
              {summary.overallPercent !== null ? `${summary.overallPercent}%` : "—"}
            </span>
          </div>
          <div className={styles.metricBlock}>
            <span className={styles.metricLabel}>Last 5</span>
            <div className={styles.metricRow}>
              <span className={styles.metricValue}>
                {summary.recentFivePercent !== null ? `${summary.recentFivePercent}%` : "—"}
              </span>
              {deltaText !== null && (
                <span className={`${styles.deltaBadge} ${deltaTone}`} aria-label={deltaAriaLabel}>
                  {delta !== null && delta > 0 ? (
                    <ArrowUp size={13} aria-hidden="true" />
                  ) : delta !== null && delta < 0 ? (
                    <ArrowDown size={13} aria-hidden="true" />
                  ) : (
                    <Minus size={13} aria-hidden="true" />
                  )}
                  <span>{deltaText}</span>
                </span>
              )}
            </div>
          </div>
        </div>

        <div className={styles.modeFilterGroup} role="group" aria-label="Filter sessions by mode">
          <button
            type="button"
            className={styles.modeChip}
            aria-pressed={modeFilter === "exam"}
            onClick={() => toggleMode("exam")}
          >
            <span className={styles.modeChipLabel}>
              <span className={styles.markerExam} aria-hidden="true" />
              <span>Exam</span>
            </span>
            <span className={styles.modeChipStat}>
              {summary.examPercent !== null ? `${summary.examPercent}%` : "—"} ({summary.examCount})
            </span>
          </button>

          <button
            type="button"
            className={styles.modeChip}
            aria-pressed={modeFilter === "study"}
            onClick={() => toggleMode("study")}
          >
            <span className={styles.modeChipLabel}>
              <span className={styles.markerStudy} aria-hidden="true" />
              <span>Study</span>
            </span>
            <span className={styles.modeChipStat}>
              {summary.studyPercent !== null ? `${summary.studyPercent}%` : "—"} ({summary.studyCount})
            </span>
          </button>
        </div>

        {modeFilter !== "all" && (
          <button
            type="button"
            className={styles.clearModeFilter}
            onClick={() => onModeFilterChange("all")}
          >
            <X size={14} aria-hidden="true" />
            <span>Showing {modeFilter === "exam" ? "Exam" : "Study"} sessions · Clear</span>
          </button>
        )}
      </div>
    </div>
  );
}
