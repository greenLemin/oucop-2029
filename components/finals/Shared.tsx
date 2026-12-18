"use client";

import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { ClipboardList, FileText, Sparkles, Zap } from "lucide-react";
import { useAnnounce, type AnnouncePoliteness } from "@/components/a11y/LiveAnnouncer";
import { sourceLink } from "@/lib/finals/links";
import type { Source } from "@/lib/finals/types";
import type { PracticeTool } from "@/lib/finals/practice-tools";

export type { PracticeTool };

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

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === "function") ref(value);
  else ref.current = value;
}

export function Notice({
  children,
  error = false,
  id,
  tabIndex,
  ref,
}: {
  children: ReactNode;
  error?: boolean;
  id?: string;
  tabIndex?: number;
  ref?: Ref<HTMLParagraphElement>;
}) {
  const announce = useAnnounce();
  const nodeRef = useRef<HTMLParagraphElement>(null);
  const lastAnnounced = useRef<{ text: string; politeness: AnnouncePoliteness } | null>(null);

  useEffect(() => {
    const text = nodeRef.current?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const politeness: AnnouncePoliteness = error ? "assertive" : "polite";
    if (!text) return;
    if (lastAnnounced.current?.text === text && lastAnnounced.current?.politeness === politeness) return;
    lastAnnounced.current = { text, politeness };
    announce(text, politeness);
  }, [children, error, announce]);

  return (
    <p
      id={id}
      ref={(node) => {
        nodeRef.current = node;
        assignRef(ref, node);
      }}
      tabIndex={tabIndex}
      className={"notice" + (error ? " error" : "")}
    >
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
