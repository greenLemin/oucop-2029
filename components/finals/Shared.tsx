"use client";

import { useState, type ReactNode } from "react";
import { ClipboardList, FileText, Sparkles, Zap } from "lucide-react";
import type { PracticeTool } from "@/lib/finals/practice-capabilities";
import type { Source } from "@/lib/finals/types";
import { useCitationDrawer } from "./citation-drawer-context";

export type { PracticeTool };
export { sanitizeDisplaySnippet } from "@/lib/finals/pua-symbols";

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
  const choices: { tool: PracticeTool; label: string; icon: typeof Sparkles }[] = [
    { tool: "ai", label: "AI exams", icon: Sparkles },
  ];
  if (hasPremade) choices.unshift({ tool: "premade", label: "Premade exams", icon: ClipboardList });
  if (hasDrills) choices.push({ tool: "drills", label: "Quick drills", icon: Zap });
  if (choices.length < 2) return null;

  return (
    <nav className="segmented-control" aria-label="Practice tools">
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
    </nav>
  );
}

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <div className={"notice" + (error ? " error" : "")} role={error ? "alert" : "status"}>
      {children}
    </div>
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

export function formatCitationLabel(label: string, page?: number | null): string {
  const hashMatch = /#page=(\d+)\b/i.exec(label);
  const resolvedPage =
    page && page > 0
      ? page
      : hashMatch
        ? Number.parseInt(hashMatch[1], 10)
        : null;
  const cleaned = cleanSourceLabel(label);
  if (cleaned && resolvedPage && resolvedPage > 0) {
    if (new RegExp(`\\bp\\.\\s*${resolvedPage}\\b`, "i").test(cleaned)) {
      return cleaned;
    }
    return `${cleaned} · p. ${resolvedPage}`;
  }
  if (cleaned) return cleaned;
  if (resolvedPage && resolvedPage > 0) return `p. ${resolvedPage}`;
  return "Source";
}

export function SourceLinks({
  course,
  sources,
  maxVisible,
  highlightQuery,
}: {
  course: string;
  sources: Source[];
  maxVisible?: number;
  highlightQuery?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const { openCitation } = useCitationDrawer();

  if (!sources.length) return null;

  const limit = maxVisible !== undefined && maxVisible > 0 ? maxVisible : sources.length;
  const collapsible = sources.length > limit;
  const visibleSources = collapsible && !expanded ? sources.slice(0, limit) : sources;
  const hiddenCount = sources.length - limit;

  return (
    <ul className="sources-pills" aria-label="Course sources">
      {visibleSources.map((source, index) => {
        const label = formatCitationLabel(source.label, source.page);
        return (
          <li key={source.documentId + "-" + source.page + "-" + index}>
            <button
              type="button"
              className="citation-pill"
              onClick={(event) =>
                openCitation(
                  {
                    course,
                    documentId: source.documentId,
                    page: source.page,
                    label: cleanSourceLabel(source.label) || label,
                    highlightQuery,
                  },
                  event.currentTarget,
                )
              }
            >
              <FileText size={13} aria-hidden="true" />
              <span>{label}</span>
            </button>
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
