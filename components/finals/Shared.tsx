"use client";

import { useState, type ReactNode } from "react";
import { ClipboardList, FileText, Sparkles, Zap } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import { sanitizeDisplaySnippet } from "@/lib/finals/text";
import type { Source } from "@/lib/finals/types";
import { isPlainLeftClick, useCitationPreview } from "./CitationPreviewContext";

export { sanitizeDisplaySnippet };
export type PracticeTool = "premade" | "ai" | "drills";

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

export function CitationPillLink({
  href,
  label,
}: {
  href: string;
  label: string;
}) {
  const preview = useCitationPreview();
  const displayLabel = cleanSourceLabel(label) || "Source";

  return (
    <a
      className="citation-pill"
      target="_blank"
      rel="noreferrer"
      href={href}
      onClick={(event) => {
        if (preview && isPlainLeftClick(event) && preview.openHref(href, displayLabel)) {
          event.preventDefault();
        }
      }}
    >
      <FileText size={13} aria-hidden="true" />
      <span>{displayLabel}</span>
    </a>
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
  const preview = useCitationPreview();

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
        const href = sourceLink(course, source);
        return (
          <li key={source.documentId + "-" + source.page + "-" + index}>
            <a
              className="citation-pill"
              target="_blank"
              rel="noreferrer"
              href={href}
              onClick={(event) => {
                if (preview && isPlainLeftClick(event)) {
                  event.preventDefault();
                  preview.openSource(source, course);
                }
              }}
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
