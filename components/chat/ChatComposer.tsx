"use client";

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowUp, FileText, Image as ImageIcon, Square, Video, X } from "lucide-react";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { ModelThinkingPicker } from "./ModelThinkingPicker";
import { StatusAnnouncer } from "@/components/ui/status-announcer";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
import type { AttachmentItem, Model, Skill } from "./types";

type Props = {
  owner?: boolean;
  courseTitle?: string;
  text: string;
  onTextChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  busy: boolean;
  status: string;
  streamAnnouncement?: string;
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

export function formatSourcePillLabel(
  sourceCount: number,
  evidenceOnly: boolean,
): string | null {
  const countLabel =
    sourceCount > 0
      ? `${sourceCount} source${sourceCount === 1 ? "" : "s"}`
      : "";
  if (countLabel && evidenceOnly) return `${countLabel} · Sources only`;
  if (countLabel) return countLabel;
  if (evidenceOnly) return "Sources only";
  return null;
}

function fileIcon(name: string) {
  if (/\.(png|jpe?g|webp|gif)$/i.test(name))
    return <ImageIcon size={13} aria-hidden="true" />;
  if (/\.(mp4|webm|mov)$/i.test(name))
    return <Video size={13} aria-hidden="true" />;
  return <FileText size={13} aria-hidden="true" />;
}

export function ChatErrorBanner(props: {
  error: string;
  signInHref?: string;
  retryAvailable?: boolean;
  busy?: boolean;
  onRetryError?: () => void;
  onDismissError: () => void;
}) {
  if (!props.error) return null;
  return (
    <div role="alert" className="chat-error-banner">
      <span className="chat-error-text">{props.error}</span>
      <div className="chat-error-actions">
        {props.signInHref ? (
          <a
            className="chat-error-retry chat-error-signin"
            href={props.signInHref}
            target="_top"
          >
            Sign in
          </a>
        ) : (
          props.onRetryError &&
          props.retryAvailable !== false && (
            <button
              type="button"
              className="chat-error-retry"
              disabled={props.busy}
              onClick={props.onRetryError}
            >
              Retry
            </button>
          )
        )}
        <button
          type="button"
          className="chat-error-dismiss"
          onClick={props.onDismissError}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

export const ChatComposer = memo(function ChatComposer(props: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const stopButtonFocusedRef = useRef(false);
  const wasBusyRef = useRef(props.busy);
  const skillListboxId = useId();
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

  const fitTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  }, []);

  useEffect(() => {
    window.addEventListener("resize", fitTextarea);
    return () => window.removeEventListener("resize", fitTextarea);
  }, [fitTextarea]);

  useEffect(() => {
    const frame = requestAnimationFrame(fitTextarea);
    return () => cancelAnimationFrame(frame);
  }, [props.text, fitTextarea]);

  useEffect(() => {
    if (props.focusSignal > 0) textareaRef.current?.focus();
  }, [props.focusSignal]);

  useEffect(() => {
    if (wasBusyRef.current && !props.busy && stopButtonFocusedRef.current) {
      stopButtonFocusedRef.current = false;
      textareaRef.current?.focus();
    } else if (!props.busy) {
      stopButtonFocusedRef.current = false;
    }
    wasBusyRef.current = props.busy;
  }, [props.busy]);

  const applySkill = (skill: Skill) => {
    props.onTextChange(
      props.text.replace(/[@/][a-z0-9-]*$/i, "@" + skill.slug + " "),
    );
    props.onActivateSkill(skill.id);
    setSkillIndex(0);
    setDismissedSkillText(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const activeSkills = useMemo(() => {
    const threadSkillSet = new Set(props.threadSkillIds);
    return props.skills
      .filter((s) => props.skillIds.includes(s.id) || threadSkillSet.has(s.id))
      .map((skill) => ({
        skill,
        isThreadSkill: threadSkillSet.has(skill.id),
      }));
  }, [props.skills, props.skillIds, props.threadSkillIds]);
  const selectedSavedFiles = useMemo(
    () =>
      props.attachments.filter((a) =>
        props.selectedAttachments.includes(a.id),
      ),
    [props.attachments, props.selectedAttachments],
  );
  const sourcePillLabel = formatSourcePillLabel(
    props.sourceIds.length,
    props.evidenceOnly,
  );
  const hasPills =
    props.editing ||
    activeSkills.length > 0 ||
    sourcePillLabel !== null ||
    props.files.length > 0 ||
    selectedSavedFiles.length > 0;

  const clampedPct = Math.max(0, Math.min(100, props.contextPercent));
  const ringRadius = 7;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset = ringCircumference * (1 - clampedPct / 100);
  const ringTone =
    clampedPct >= 80 ? "is-high" : clampedPct >= 50 ? "is-mid" : "is-low";

  return (
    <div className="chat-compose-shell">
      <ChatErrorBanner
        error={props.error}
        signInHref={props.signInHref}
        retryAvailable={props.retryAvailable}
        busy={props.busy}
        onRetryError={props.onRetryError}
        onDismissError={props.onDismissError}
      />

      {props.status && (
        <div className="chat-live-status">
          <span className="chat-live-dot" aria-hidden="true" />
          <span>{props.status}</span>
        </div>
      )}

      <StatusAnnouncer srOnly message={props.streamAnnouncement} />

      <div
        className={"chat-composer" + (dragging ? " is-dragging" : "")}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const dropped = Array.from(e.dataTransfer.files);
          if (dropped.length) props.onAddFiles(dropped);
        }}
      >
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
          <div className="chat-active-pills">
            {props.editing && (
              <span className="chat-pill is-editing">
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
            {activeSkills.map(({ skill: s, isThreadSkill }) => {
              const scopeLabel = isThreadSkill ? "This chat" : "This message";
              return (
                <span
                  className={
                    "chat-pill is-skill " +
                    (isThreadSkill ? "is-skill-thread" : "is-skill-message")
                  }
                  key={s.id}
                >
                  <span className="chat-pill-name">@{s.slug}</span>
                  <span className="chat-pill-scope">{scopeLabel}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${scopeLabel.toLowerCase()} skill ${s.name}`}
                    onClick={() => props.onRemoveSkill(s.id)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
            {sourcePillLabel && (
              <span className="chat-pill is-source">
                <button
                  type="button"
                  className="chat-pill-label-btn"
                  onClick={props.onOpenSources}
                >
                  <span className="chat-pill-name">{sourcePillLabel}</span>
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
              <span className="chat-pill is-file" key={a.id}>
                {fileIcon(a.name)}
                <span className="chat-pill-name">{a.name}</span>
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
              <span className="chat-pill is-file" key={f.name + "-" + i}>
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
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                applySkill(
                  matchingSkills[activeSkillIndex] ?? matchingSkills[0],
                );
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!props.busy && props.canSend) props.onSend();
            }
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              props.onAddFiles(Array.from(e.clipboardData.files));
            }
          }}
          placeholder={props.courseTitle ? "Ask about " + props.courseTitle + "…" : "Ask anything about your courses…"}
          aria-label="Message"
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
            <div className="chat-ring-wrap">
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
            </div>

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
                onFocus={() => {
                  stopButtonFocusedRef.current = true;
                }}
                onBlur={() => {
                  stopButtonFocusedRef.current = false;
                }}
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
});
