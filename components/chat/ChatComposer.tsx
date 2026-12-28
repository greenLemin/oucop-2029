"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowUp, FileText, Image as ImageIcon, Square, Video, X } from "lucide-react";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { ModelThinkingPicker } from "./ModelThinkingPicker";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
import type { AttachmentItem, Model, Skill } from "./types";
import styles from "./ChatComposer.module.css";
import {
  COMPOSER_MAX_HEIGHT_PX,
  dataTransferHasFiles,
  filesFromDataTransfer,
  pastedFiles,
  shouldComposerSendOnEnter,
} from "./composer-interaction";
import { ChatErrorBanner } from "./ChatErrorBanner";

export { ChatErrorBanner } from "./ChatErrorBanner";

type Props = {
  owner?: boolean;
  courseTitle?: string;
  text: string;
  onTextChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  busy: boolean;
  status: string;
  error: string;
  retryAvailable?: boolean;
  signInHref?: string;
  onRetryError: () => void;
  onDismissError: () => void;
  canSend: boolean;
  editing: boolean;
  onCancelEdit: () => void;
  models: Model[];
  loadingModels?: boolean;
  model: string;
  effort: string;
  onSelectModel: (modelKey: string, effort: string) => void;
  skills: Skill[];
  skillIds: string[];
  threadSkillIds: string[];
  onRemoveSkill: (id: string) => void;
  onActivateSkill: (id: string) => void;
  sourceIds: string[];
  evidenceOnly: boolean;
  onClearSources: () => void;
  files: File[];
  onAddFiles: (incoming: File[]) => void;
  onRemoveFile: (index: number) => void;
  attachments: AttachmentItem[];
  selectedAttachments: string[];
  onToggleAttachment: (id: string) => void;
  onOpenSkills: () => void;
  onOpenSources: () => void;
  onOpenFiles: () => void;
  contextPercent: number;
  hasCompacted: boolean;
  focusSignal: number;
};

function fileIcon(name: string) {
  if (/\.(png|jpe?g|webp|gif)$/i.test(name))
    return <ImageIcon size={13} aria-hidden="true" />;
  if (/\.(mp4|webm|mov)$/i.test(name))
    return <Video size={13} aria-hidden="true" />;
  return <FileText size={13} aria-hidden="true" />;
}

export function ChatComposer(props: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const dragDepthRef = useRef(0);
  const composingRef = useRef(false);
  const skillListboxId = useId();
  const attachmentHintId = useId();
  const dragStatusId = useId();
  const [dragging, setDragging] = useState(false);
  const [skillIndex, setSkillIndex] = useState(0);
  const [dismissedSkillText, setDismissedSkillText] = useState<string | null>(
    null,
  );
  const {
    id: ringPopoverId,
    triggerRef: ringTriggerRef,
    popoverRef: ringPopoverRef,
    open: ringPopoverOpen,
  } = useAnchoredPopover({ placement: "top", align: "end" });

  const triggerMatch = /(?:^|\s)[@/]([a-z0-9-]*)$/i.exec(props.text);
  const matchingSkills = triggerMatch
    ? props.skills.filter((s) =>
        s.slug.startsWith(triggerMatch[1].toLowerCase()),
      )
    : [];
  const showSkillSuggestions =
    matchingSkills.length > 0 && dismissedSkillText !== props.text;
  const activeSkillIndex = matchingSkills.length
    ? skillIndex % matchingSkills.length
    : 0;
  const activeSkill = showSkillSuggestions
    ? (matchingSkills[activeSkillIndex] ?? matchingSkills[0])
    : undefined;

  const fitTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height =
      Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT_PX) + "px";
  }, []);

  useEffect(() => {
    fitTextareaHeight();
    window.addEventListener("resize", fitTextareaHeight);
    return () => window.removeEventListener("resize", fitTextareaHeight);
  }, [props.text, fitTextareaHeight]);

  useEffect(() => {
    const shell = shellRef.current;
    const vv = window.visualViewport;
    if (!shell || !vv) return;
    const syncKeyboardInset = () => {
      const inset = vv.scale > 1.01 ? 0 : Math.max(
        0,
        window.innerHeight - vv.height - vv.offsetTop,
      );
      shell.style.setProperty(
        "--composer-keyboard-inset",
        inset > 48 ? `${inset}px` : "0px",
      );
    };
    syncKeyboardInset();
    vv.addEventListener("resize", syncKeyboardInset);
    vv.addEventListener("scroll", syncKeyboardInset);
    return () => {
      vv.removeEventListener("resize", syncKeyboardInset);
      vv.removeEventListener("scroll", syncKeyboardInset);
      shell.style.removeProperty("--composer-keyboard-inset");
    };
  }, []);

  useEffect(() => {
    if (props.focusSignal > 0) textareaRef.current?.focus();
  }, [props.focusSignal]);

  const applySkill = (skill: Skill) => {
    props.onTextChange(
      props.text.replace(/[@/][a-z0-9-]*$/i, "@" + skill.slug + " "),
    );
    props.onActivateSkill(skill.id);
    setSkillIndex(0);
    setDismissedSkillText(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const activeSkills = props.skills.filter(
    (s) =>
      props.skillIds.includes(s.id) || props.threadSkillIds.includes(s.id),
  );
  const selectedSavedFiles = props.attachments.filter((a) =>
    props.selectedAttachments.includes(a.id),
  );
  const hasPills =
    props.editing ||
    activeSkills.length > 0 ||
    props.sourceIds.length > 0 ||
    props.evidenceOnly ||
    props.files.length > 0 ||
    selectedSavedFiles.length > 0;

  const clampedPct = Math.max(0, Math.min(100, props.contextPercent));
  const ringRadius = 7;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset = ringCircumference * (1 - clampedPct / 100);
  const ringTone =
    clampedPct >= 80 ? "is-high" : clampedPct >= 50 ? "is-mid" : "is-low";

  const attachmentCount =
    props.files.length +
    selectedSavedFiles.length +
    activeSkills.length +
    (props.sourceIds.length > 0 || props.evidenceOnly ? 1 : 0) +
    (props.editing ? 1 : 0);
  const textareaDescribedBy = [
    attachmentCount > 0 ? attachmentHintId : null,
    dragging ? dragStatusId : null,
  ]
    .filter(Boolean)
    .join(" ") || undefined;

  const handleComposerPaste = (
    e: React.ClipboardEvent<HTMLTextAreaElement>,
  ) => {
    const files = pastedFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    props.onAddFiles(files);
  };

  return (
    <div ref={shellRef} className={`chat-compose-shell ${styles.root}`}>
      <ChatErrorBanner
        error={props.error}
        signInHref={props.signInHref}
        retryAvailable={props.retryAvailable}
        busy={props.busy}
        onRetryError={props.onRetryError}
        onDismissError={props.onDismissError}
      />

      {props.status && (
        <div role="status" className="chat-live-status">
          <span className="chat-live-dot" aria-hidden="true" />
          <span>{props.status}</span>
        </div>
      )}

      <div
        className={
          `chat-composer ${styles.composer}` + (dragging ? " is-dragging" : "")
        }
        onDragEnter={(e) => {
          if (!dataTransferHasFiles(e.dataTransfer)) return;
          e.preventDefault();
          dragDepthRef.current += 1;
          setDragging(true);
        }}
        onDragOver={(e) => {
          if (!dataTransferHasFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!dataTransferHasFiles(e.dataTransfer)) return;
          e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDragging(false);
        }}
        onDrop={(e) => {
          if (!dataTransferHasFiles(e.dataTransfer)) return;
          e.preventDefault();
          dragDepthRef.current = 0;
          setDragging(false);
          const dropped = filesFromDataTransfer(e.dataTransfer);
          if (dropped.length) props.onAddFiles(dropped);
        }}
      >
        {dragging && (
          <div className={styles.dragHint} aria-hidden="true">
            Drop files to attach
          </div>
        )}
        <p id={dragStatusId} className={styles.srOnly} role="status">
          {dragging ? "Release to attach files to your message." : ""}
        </p>
        {showSkillSuggestions && (
          <div
            id={skillListboxId}
            className="chat-skill-autocomplete"
            role="listbox"
            aria-label="Skill suggestions"
          >
            {matchingSkills.map((s, idx) => (
              <button
                key={s.id}
                id={`${skillListboxId}-${s.id}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={idx === activeSkillIndex}
                className={idx === activeSkillIndex ? "is-highlighted" : ""}
                onMouseEnter={() => setSkillIndex(idx)}
                onClick={() => applySkill(s)}
              >
                <span className="chat-skill-slug">@{s.slug}</span>
                <span className="chat-skill-desc">
                  {s.description || s.name}
                </span>
              </button>
            ))}
          </div>
        )}

        {hasPills && (
          <div
            className="chat-active-pills"
            role="list"
            aria-label="Message attachments and context"
          >
            <span id={attachmentHintId} className={styles.srOnly}>
              {attachmentCount === 1
                ? "1 attachment or context item on this message."
                : `${attachmentCount} attachments or context items on this message.`}
            </span>
            {props.editing && (
              <span className="chat-pill is-editing" role="listitem">
                <span>Editing message</span>
                <button
                  type="button"
                  aria-label="Cancel editing"
                  onClick={props.onCancelEdit}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            )}
            {activeSkills.map((s) => (
              <span className="chat-pill is-skill" key={s.id} role="listitem">
                <span>@{s.slug}</span>
                <button
                  type="button"
                  aria-label={"Remove skill " + s.name}
                  onClick={() => props.onRemoveSkill(s.id)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            ))}
            {(props.sourceIds.length > 0 || props.evidenceOnly) && (
              <span className="chat-pill is-source" role="listitem">
                <button
                  type="button"
                  className="chat-pill-label-btn"
                  onClick={props.onOpenSources}
                >
                  {props.sourceIds.length > 0
                    ? `${props.sourceIds.length} source${props.sourceIds.length === 1 ? "" : "s"}`
                    : "Sources only"}
                </button>
                <button
                  type="button"
                  aria-label="Reset source focus"
                  onClick={props.onClearSources}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            )}
            {selectedSavedFiles.map((a) => (
              <span className="chat-pill is-file" key={a.id} role="listitem">
                {fileIcon(a.name)}
                <span className="chat-pill-name">{a.name}</span>
                {a.status !== "ready" && !/^(?:image|video|audio)\//.test(a.mimeType) && (
                  <span className={styles.fileState}>
                    {a.status === "failed" || a.status === "error" ? "Not readable" : a.status === "uploaded" ? "Not read yet" : props.busy ? "Processing" : "Partly read"}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={"Detach " + a.name}
                  onClick={() => props.onToggleAttachment(a.id)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            ))}
            {props.files.map((f, i) => (
              <span
                className="chat-pill is-file"
                key={f.name + "-" + i}
                role="listitem"
              >
                {fileIcon(f.name)}
                <span className="chat-pill-name">{f.name}</span>
                <button
                  type="button"
                  aria-label={"Remove " + f.name}
                  onClick={() => props.onRemoveFile(i)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          value={props.text}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showSkillSuggestions}
          aria-controls={showSkillSuggestions ? skillListboxId : undefined}
          aria-activedescendant={
            activeSkill ? `${skillListboxId}-${activeSkill.id}` : undefined
          }
          onChange={(e) => {
            setSkillIndex(0);
            setDismissedSkillText(null);
            props.onTextChange(e.target.value);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (showSkillSuggestions) {
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedSkillText(props.text);
                return;
              }
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSkillIndex((i) => (i + 1) % matchingSkills.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSkillIndex(
                  (i) => (i - 1 + matchingSkills.length) % matchingSkills.length,
                );
                return;
              }
              if (
                shouldComposerSendOnEnter(
                  e.key,
                  e.shiftKey,
                  composingRef.current,
                  e.nativeEvent.isComposing,
                  e.keyCode,
                )
              ) {
                e.preventDefault();
                applySkill(
                  matchingSkills[activeSkillIndex] ?? matchingSkills[0],
                );
                return;
              }
            }
            if (
              shouldComposerSendOnEnter(
                e.key,
                e.shiftKey,
                composingRef.current,
                e.nativeEvent.isComposing,
                e.keyCode,
              )
            ) {
              e.preventDefault();
              if (!props.busy && props.canSend) props.onSend();
            }
          }}
          onPaste={handleComposerPaste}
          placeholder={props.courseTitle ? "Ask about " + props.courseTitle + "…" : "Ask anything about your courses…"}
          aria-label="Message"
          aria-describedby={textareaDescribedBy}
          enterKeyHint="send"
        />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const picked = Array.from(e.target.files || []);
            if (picked.length) props.onAddFiles(picked);
            e.target.value = "";
          }}
        />

        <div className="chat-composer-bar">
          <div className="chat-composer-left">
            <ComposerPlusMenu
              courseTitle={props.courseTitle}
              activeSkillCount={activeSkills.length}
              focusedSourceCount={props.sourceIds.length}
              evidenceOnly={props.evidenceOnly}
              threadFileCount={props.attachments.length}
              onAttachClick={() => fileInputRef.current?.click()}
              onOpenSkills={props.onOpenSkills}
              onOpenSources={props.onOpenSources}
              onOpenFiles={props.onOpenFiles}
              disabled={props.busy}
            />
          </div>

          <div className="chat-composer-right">
            {(clampedPct >= 10 || props.hasCompacted) && <div className="chat-ring-wrap">
              <button
                ref={ringTriggerRef}
                type="button"
                className={"chat-context-ring " + ringTone}
                popoverTarget={ringPopoverId}
                aria-controls={ringPopoverId}
                aria-expanded={ringPopoverOpen}
                aria-label={`Memory used: ${Math.round(clampedPct)}%`}
                title={`Memory: ${Math.round(clampedPct)}% used`}
              >
                <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true">
                  <circle
                    cx="9"
                    cy="9"
                    r={ringRadius}
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity="0.2"
                    strokeWidth="2"
                  />
                  <circle
                    cx="9"
                    cy="9"
                    r={ringRadius}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeDasharray={ringCircumference}
                    strokeDashoffset={ringDashOffset}
                    strokeLinecap="round"
                    transform="rotate(-90 9 9)"
                  />
                </svg>
              </button>
              <div
                id={ringPopoverId}
                ref={ringPopoverRef}
                popover="auto"
                role="group"
                aria-label="Conversation memory"
                className="chat-popover chat-ring-popover"
                data-align="end"
              >
                <strong>Conversation memory</strong>
                <p>
                  {Math.round(clampedPct)}% of the chat length is in use.{" "}
                  {props.hasCompacted
                    ? "Earlier messages were automatically summarized so you can keep going."
                    : "Earlier messages are summarized automatically when needed."}
                </p>
              </div>
            </div>}

            <ModelThinkingPicker
              owner={props.owner}
              models={props.models}
              loading={props.loadingModels}
              modelKey={props.model}
              effort={props.effort}
              onSelect={props.onSelectModel}
              disabled={props.busy}
            />

            {props.busy ? (
              <button
                type="button"
                className="chat-send-circle is-stop"
                aria-label="Stop generating"
                title="Stop generating"
                onClick={props.onStop}
              >
                <Square size={14} fill="currentColor" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                className="chat-send-circle"
                aria-label="Send message"
                title="Send message"
                onClick={props.onSend}
                disabled={!props.canSend}
              >
                <ArrowUp size={18} strokeWidth={2.25} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      <p className="chat-disclaimer">
        AI can make mistakes. Check important details against your course
        materials.
      </p>
    </div>
  );
}
