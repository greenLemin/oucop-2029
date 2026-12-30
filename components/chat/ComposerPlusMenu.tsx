"use client";

import {
  BookOpen,
  FolderOpen,
  Paperclip,
  Plus,
  Sparkles,
} from "lucide-react";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";

type Props = {
  courseTitle?: string;
  activeSkillCount: number;
  focusedSourceCount: number;
  evidenceOnly: boolean;
  threadFileCount: number;
  onAttachClick: () => void;
  onOpenSkills: () => void;
  onOpenSources: () => void;
  onOpenFiles: () => void;
  disabled?: boolean;
};

export function formatSourceMenuBadge(
  focusedSourceCount: number,
  evidenceOnly: boolean,
): string | null {
  if (focusedSourceCount > 0 && evidenceOnly) {
    return `${focusedSourceCount} · Only`;
  }
  if (focusedSourceCount > 0) return String(focusedSourceCount);
  if (evidenceOnly) return "Only";
  return null;
}

export function ComposerPlusMenu({
  courseTitle,
  activeSkillCount,
  focusedSourceCount,
  evidenceOnly,
  threadFileCount,
  onAttachClick,
  onOpenSkills,
  onOpenSources,
  onOpenFiles,
  disabled,
}: Props) {
  const { id, triggerRef, popoverRef, open, close } = useAnchoredPopover({
    placement: "top",
    align: "start",
    itemSelector: "button.chat-menu-item:not(:disabled)",
  });

  const sourceMenuBadge = formatSourceMenuBadge(
    focusedSourceCount,
    evidenceOnly,
  );

  return (
    <div className="chat-plus-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="chat-plus-btn"
        popoverTarget={id}
        aria-controls={id}
        aria-label="Attach files, skills, or sources"
        aria-expanded={open}
        disabled={disabled}
      >
        <Plus size={18} aria-hidden="true" />
      </button>

      <div
        id={id}
        ref={popoverRef}
        popover="auto"
        role="group"
        className="chat-popover chat-plus-popover"
        data-align="start"
        aria-label="Composer options"
      >
        <button
          type="button"
          className="chat-menu-item"
          onClick={() => {
            close();
            onAttachClick();
          }}
        >
          <Paperclip size={16} aria-hidden="true" />
          <span className="chat-menu-text">
            <strong>Attach files or media</strong>
            <small>PDFs, slides, docs, images, or video</small>
          </span>
        </button>

        <button
          type="button"
          className="chat-menu-item"
          onClick={() => {
            close();
            onOpenSkills();
          }}
        >
          <Sparkles size={16} aria-hidden="true" />
          <span className="chat-menu-text">
            <strong>Skills</strong>
            <small>Reusable instructions (@ or / to trigger)</small>
          </span>
          {activeSkillCount > 0 && (
            <span className="chat-menu-badge">{activeSkillCount}</span>
          )}
        </button>

        <hr className="chat-menu-sep" aria-hidden="true" />

        <button
          type="button"
          className="chat-menu-item is-secondary"
          onClick={() => {
            close();
            onOpenSources();
          }}
        >
          <BookOpen size={16} aria-hidden="true" />
          <span className="chat-menu-text">
            <strong>Focus on specific sources</strong>
            <small>{courseTitle ? "Search this course’s materials" : "All courses are searched automatically"}</small>
          </span>
          {sourceMenuBadge && (
            <span className="chat-menu-badge">{sourceMenuBadge}</span>
          )}
        </button>

        {threadFileCount > 0 && (
          <button
            type="button"
            className="chat-menu-item is-secondary"
            onClick={() => {
              close();
              onOpenFiles();
            }}
          >
            <FolderOpen size={16} aria-hidden="true" />
            <span className="chat-menu-text">
              <strong>Chat files</strong>
              <small>Manage uploaded files in this chat</small>
            </span>
            <span className="chat-menu-badge">{threadFileCount}</span>
          </button>
        )}
      </div>
    </div>
  );
}
