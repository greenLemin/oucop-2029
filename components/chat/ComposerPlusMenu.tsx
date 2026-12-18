"use client";

import {
  BookOpen,
  Check,
  ClipboardCheck,
  FolderOpen,
  GraduationCap,
  Paperclip,
  Plus,
  Sparkles,
} from "lucide-react";
import { useAnchoredMenu } from "@/hooks/use-anchored-menu";

type Props = {
  courseTitle?: string;
  uploadsAllowed?: boolean;
  signInHref?: string;
  study: boolean;
  onToggleStudy: () => void;
  quiz: boolean;
  onToggleQuiz: () => void;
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

export function ComposerPlusMenu({
  courseTitle,
  uploadsAllowed = true,
  signInHref,
  study,
  onToggleStudy,
  quiz,
  onToggleQuiz,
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
  const { id, triggerRef, popoverRef, open, close, onKeyDown } =
    useAnchoredMenu("top", "start");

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
        role="dialog"
        aria-label="Composer options"
        onKeyDown={onKeyDown}
      >
        {uploadsAllowed ? (
          <button
            type="button"
            className="chat-menu-item"
            onClick={() => {
              close({ restoreFocus: false });
              onAttachClick();
            }}
          >
            <Paperclip size={16} aria-hidden="true" />
            <span className="chat-menu-text">
              <strong>Attach files or media</strong>
              <small>PDFs, slides, docs, images, or video</small>
            </span>
          </button>
        ) : signInHref ? (
          <a
            className="chat-menu-item"
            href={signInHref}
            target="_top"
            onClick={() => close({ restoreFocus: false })}
          >
            <Paperclip size={16} aria-hidden="true" />
            <span className="chat-menu-text">
              <strong>Sign in to attach files</strong>
              <small>Upload PDFs, slides, docs, images, or video</small>
            </span>
          </a>
        ) : null}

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
          className={"chat-menu-item" + (quiz ? " is-active" : "")}
          aria-pressed={quiz}
          onClick={() => {
            onToggleQuiz();
            close();
          }}
        >
          <ClipboardCheck size={16} aria-hidden="true" />
          <span className="chat-menu-text">
            <strong>Quiz mode</strong>
            <small>Builds an interactive practice quiz</small>
          </span>
          {quiz && <Check size={15} className="chat-menu-check" aria-hidden="true" />}
        </button>

        <button
          type="button"
          className="chat-menu-item"
          onClick={() => {
            close({ restoreFocus: false });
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
            close({ restoreFocus: false });
            onOpenSources();
          }}
        >
          <BookOpen size={16} aria-hidden="true" />
          <span className="chat-menu-text">
            <strong>Focus on specific sources</strong>
            <small>{courseTitle ? "Search this course’s materials" : "All courses are searched automatically"}</small>
          </span>
          {(focusedSourceCount > 0 || evidenceOnly) && (
            <span className="chat-menu-badge">
              {focusedSourceCount > 0 ? focusedSourceCount : "Only"}
            </span>
          )}
        </button>

        {threadFileCount > 0 && (
          <button
            type="button"
            className="chat-menu-item is-secondary"
            onClick={() => {
              close({ restoreFocus: false });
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
