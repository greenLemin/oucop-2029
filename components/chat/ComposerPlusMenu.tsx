"use client";

import {
  Check,
  FolderOpen,
  GraduationCap,
  Paperclip,
  Plus,
  Sparkles,
} from "lucide-react";
import { useAnchoredPopover } from "./popover";

type Props = {
  study: boolean;
  onToggleStudy: () => void;
  activeSkillCount: number;
  threadFileCount: number;
  onAttachClick: () => void;
  onOpenSkills: () => void;
  onOpenFiles: () => void;
  disabled?: boolean;
};

export function ComposerPlusMenu({
  study,
  onToggleStudy,
  activeSkillCount,
  threadFileCount,
  onAttachClick,
  onOpenSkills,
  onOpenFiles,
  disabled,
}: Props) {
  const { id, triggerRef, popoverRef, open, close } =
    useAnchoredPopover("start");

  return (
    <div className="chat-plus-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="chat-plus-btn"
        popoverTarget={id}
        aria-label="Add files, study modes, or skills"
        aria-expanded={open}
        disabled={disabled}
      >
        <Plus size={18} aria-hidden="true" />
      </button>

      <div
        id={id}
        ref={popoverRef}
        popover="auto"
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
          className={"chat-menu-item" + (study ? " is-active" : "")}
          aria-pressed={study}
          onClick={() => {
            onToggleStudy();
            close();
          }}
        >
          <GraduationCap size={16} aria-hidden="true" />
          <span className="chat-menu-text">
            <strong>Study mode</strong>
            <small>Guides you step by step with hints</small>
          </span>
          {study && <Check size={15} className="chat-menu-check" aria-hidden="true" />}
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
