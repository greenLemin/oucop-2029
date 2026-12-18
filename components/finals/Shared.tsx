"use client";

import { useRef, useState, type ReactNode } from "react";
import { ClipboardList, FileText, Sparkles, Zap } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import type { Source } from "@/lib/finals/types";
import { useTabIndicator } from "./useTabIndicator";

export type PracticeTool = "premade" | "ai" | "drills";

const puaSymbolMap: Record<string, string> = {
  "\uF0E9": "↑",
  "\uF0E1": "↑",
  "\uF0AD": "↑",
  "\uF0DD": "↑",
  "\uF0EA": "↓",
  "\uF0E2": "↓",
  "\uF0AF": "↓",
  "\uF0DF": "↓",
  "\uF0E0": "→",
  "\uF0E8": "→",
  "\uF0DE": "⇒",
  "\uF0A7": "•",
  "\uF0B7": "•",
  "\uF0D8": "•",
  "\uF075": "•",
  "\uF076": "•",
  "\uF071": "•",
  "\uF07A": "•",
  "\uF062": "β",
  "\uF06C": "λ",
  "\uF044": "Δ",
  "\uF0A5": "∞",
  "\uF0F2": "∫",
  "\uF0A2": "′",
  "\uF02B": "+",
  "\uF02D": "-",
  "\uF03D": "=",
  "\uF0B4": "×",
  "\uF0D7": "×",
};

export function sanitizeDisplaySnippet(text: string): string {
  return text
    .replace(/[\uE000-\uF8FF\uFFFD]|[\u{F0000}-\u{10FFFF}]/gu, (ch) => puaSymbolMap[ch] ?? "")
    .replace(/\u25A1/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .trim();
}

export function cleanSourceLabel(label: string): string {
  if (!/#page=\d+/i.test(label)) return label.trim();
  return label
    .replace(/#page=\d+\b\s*[,;·•|\-]\s*/gi, "")
    .replace(/\s*(?:[·•|\-,;]\s*)?#page=\d+\b/gi, "")
    .replace(/\(\s*[,;·•|\-]\s*/g, "(")
    .replace(/\s*[,;·•|\-]\s*\)/g, ")")
    .replace(/\s*(?:[·•|\-,;]\s*)?\(\s*\)/g, "")
    .replace(/^\s*[·•|\-,;]+\s*/, "")
    .replace(/\s*[·•|\-,;]+\s*$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function PracticeChoices({
  selected,
  onSelect,
  hasPremade,
  hasDrills,
}: {
  selected: PracticeTool;
  onSelect: (tool: PracticeTool) => void;
  hasPremade: boolean;
  hasDrills: boolean;
}) {
  const navRef = useRef<HTMLElement>(null);
  const choices: { tool: PracticeTool; label: string; icon: typeof Sparkles }[] = [
    { tool: "ai", label: "AI exams", icon: Sparkles },
  ];
  if (hasPremade) choices.unshift({ tool: "premade", label: "Premade exams", icon: ClipboardList });
  if (hasDrills) choices.push({ tool: "drills", label: "Quick drills", icon: Zap });
  const indicator = useTabIndicator(navRef, `${selected}:${choices.length}`);

  if (choices.length < 2) return null;

  return (
    <nav
      ref={navRef}
      className="segmented-control"
      aria-label="Practice tools"
      data-indicator-ready={indicator.ready ? "true" : undefined}
      data-indicator-animate={indicator.animate ? "true" : undefined}
    >
      {choices.map(({ tool, label, icon: Icon }) => (
        <button
          key={tool}
          type="button"
          aria-current={tool === selected ? "true" : undefined}
          onClick={() => onSelect(tool)}
        >
          <Icon size={15} aria-hidden="true" />
          <span>{label}</span>
        </button>
      ))}
      <span className="segmented-control-thumb" aria-hidden="true" style={indicator.style} />
    </nav>
  );
}

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <p className={"notice" + (error ? " error" : "")} role={error ? "alert" : "status"}>
      {children}
    </p>
  );
}

export function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      <div>{children}</div>
    </div>
  );
}

export function SourceLinks({
  course,
  sources,
  maxVisible,
}: {
  course: string;
  sources: Source[];
  maxVisible?: number;
}) {
  const [expanded, setExpanded] = useState(false);

  if (!sources.length) return null;

  const limit = maxVisible !== undefined && maxVisible > 0 ? maxVisible : sources.length;
  const collapsible = sources.length > limit;
  const visibleSources = collapsible && !expanded ? sources.slice(0, limit) : sources;
  const hiddenCount = sources.length - limit;

  return (
    <ul className="sources-pills" aria-label="Course sources">
      {visibleSources.map((source, index) => {
        const label =
          cleanSourceLabel(source.label) ||
          (source.page && source.page > 0 ? `p. ${source.page}` : "Source");
        return (
          <li key={source.documentId + "-" + source.page + "-" + index}>
            <a
              className="citation-pill"
              target="_blank"
              rel="noreferrer"
              href={sourceLink(course, source)}
            >
              <FileText size={13} aria-hidden="true" />
              <span>{label}</span>
            </a>
          </li>
        );
      })}
      {collapsible && (
        <li key="citation-more">
          <button
            type="button"
            className="citation-more"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded
              ? "Show fewer"
              : `+${hiddenCount} more ${hiddenCount === 1 ? "source" : "sources"}`}
          </button>
        </li>
      )}
    </ul>
  );
}
