"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ArrowUp, BookOpen, FileText, Image as ImageIcon, Square, Video, X } from "lucide-react";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { ModelThinkingPicker } from "./ModelThinkingPicker";
import { RecoverableErrorBanner } from "@/components/ui/async-state";
import { useAnchoredMenu } from "@/hooks/use-anchored-menu";
import type { AttachmentItem, Model, Skill } from "./types";

type Props = {
  courseTitle?: string;
  uploadsAllowed?: boolean;
  signInHref?: string;
  text: string;
  onTextChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  busy: boolean;
  status: string;
  error: string;
  onDismissError?: () => void;
  onRetryError?: () => void;
  onRetry?: () => void;
  retryAfterSeconds?: number;
  canSend: boolean;
  editing: boolean;
  onCancelEdit: () => void;
  models: Model[];
  loadingModels?: boolean;
  model: string;
  effort: string;
  onSelectModel: (modelKey: string, effort: string) => void;
  study: boolean;
  onToggleStudy: () => void;
  quiz: boolean;
  onToggleQuiz: () => void;
  skills: Skill[];
  skillIds: string[];
  threadSkillIds: string[];
  onRemoveSkill: (id: string) => void;
  onActivateSkill: (id: string) => void;
  selectedSources: { id: string; label: string }[];
  evidenceOnly: boolean;
  onRemoveSource: (id: string) => void;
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
  const uploadsAllowed = props.uploadsAllowed ?? true;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const listboxId = useId();
  const [dragging, setDragging] = useState(false);
  const [uploadNotice, setUploadNotice] = useState(false);
  const [skillIndex, setSkillIndex] = useState(0);
  const [dismissedForText, setDismissedForText] = useState<string | null>(null);
  const {
    id: ringPopoverId,
    triggerRef: ringTriggerRef,
    popoverRef: ringPopoverRef,
  } = useAnchoredMenu("top", "end");

  const triggerMatch = /(?:^|\s)[@/]([a-z0-9-]*)$/i.exec(props.text);
  const matchingSkills = triggerMatch
    ? props.skills.filter((s) =>
        s.slug.startsWith(triggerMatch[1].toLowerCase()),
      )
    : [];
  const activeSkillIndex = matchingSkills.length
    ? skillIndex % matchingSkills.length
    : 0;
  const isAutocompleteOpen =
    matchingSkills.length > 0 && dismissedForText !== props.text;
  const activeSkill = isAutocompleteOpen
    ? (matchingSkills[activeSkillIndex] ?? matchingSkills[0])
    : undefined;
  const activeOptionId = activeSkill
    ? `${listboxId}-option-${activeSkill.id}`
    : undefined;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, 200) + "px";
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [props.text]);

  useEffect(() => {
    if (props.focusSignal > 0) textareaRef.current?.focus();
  }, [props.focusSignal]);

  const applySkill = (skill: Skill) => {
    props.onTextChange(
      props.text.replace(/[@/][a-z0-9-]*$/i, "@" + skill.slug + " "),
    );
    props.onActivateSkill(skill.id);
    setDismissedForText(null);
    setSkillIndex(0);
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
    props.study ||
    props.quiz ||
    activeSkills.length > 0 ||
    props.selectedSources.length > 0 ||
    props.evidenceOnly ||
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
      {props.error && (
        <RecoverableErrorBanner
          compact
          className="chat-error-banner-wrap"
          message={props.error}
          onDismiss={props.onDismissError}
          onRetry={
            props.onRetryError ??
            (props.onRetry
              ? () => {
                  if ((props.retryAfterSeconds ?? 0) > 0) return;
                  props.onRetry?.();
                }
              : undefined)
          }
          retryLabel={
            (props.retryAfterSeconds ?? 0) > 0
              ? `Retry in ${props.retryAfterSeconds}s`
              : "Retry"
          }
          retrying={props.busy}
        />
      )}

      {props.status && (
        <div role="status" className="chat-live-status">
          <span className="chat-live-dot" aria-hidden="true" />
          <span>{props.status}</span>
        </div>
      )}

      {uploadNotice && !uploadsAllowed && (
        <div role="status" className="chat-upload-signin-banner">
          <span>Sign in to upload files or media to Tutor chats.</span>
          <div className="chat-upload-signin-actions">
            {props.signInHref && (
              <a className="chat-btn-primary" href={props.signInHref} target="_top">
                Sign in
              </a>
            )}
            <button
              type="button"
              className="chat-icon-btn"
              aria-label="Dismiss upload notice"
              onClick={() => setUploadNotice(false)}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      <div
        className={"chat-composer" + (dragging ? " is-dragging" : "")}
        onDragOver={(e) => {
          e.preventDefault();
          if (uploadsAllowed) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const dropped = Array.from(e.dataTransfer.files);
          if (!dropped.length) return;
          if (!uploadsAllowed) {
            setUploadNotice(true);
            return;
          }
          props.onAddFiles(dropped);
        }}
      >
        {isAutocompleteOpen && (
          <div
            id={listboxId}
            className="chat-skill-autocomplete"
            role="listbox"
            aria-label="Skill suggestions"
          >
            {matchingSkills.map((s, idx) => (
              <button
                key={s.id}
                id={`${listboxId}-option-${s.id}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={idx === activeSkillIndex}
                className={idx === activeSkillIndex ? "is-highlighted" : ""}
                onMouseDown={(e) => e.preventDefault()}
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
            {props.study && (
              <span className="chat-pill is-mode">
                <span>Study mode</span>
                <button
                  type="button"
                  aria-label="Turn off Study mode"
                  onClick={props.onToggleStudy}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            )}
            {props.quiz && (
              <span className="chat-pill is-mode">
                <span>Quiz mode</span>
                <button
                  type="button"
                  aria-label="Turn off Quiz mode"
                  onClick={props.onToggleQuiz}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            )}
            {activeSkills.map((s) => (
              <span className="chat-pill is-skill" key={s.id}>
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
            {props.selectedSources.length > 0 ? (
              <>
                {props.selectedSources.slice(0, 2).map((s) => (
                  <span className="chat-pill is-source" key={s.id}>
                    <FileText size={13} aria-hidden="true" />
                    <button
                      type="button"
                      className="chat-pill-label-btn"
                      onClick={props.onOpenSources}
                      title={s.label}
                    >
                      {s.label}
                    </button>
                    <button
                      type="button"
                      aria-label={"Remove " + s.label}
                      onClick={() => props.onRemoveSource(s.id)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </span>
                ))}
                {props.selectedSources.length > 2 && (
                  <button
                    type="button"
                    className="chat-pill is-source is-more"
                    onClick={props.onOpenSources}
                  >
                    +{props.selectedSources.length - 2} more
                  </button>
                )}
              </>
            ) : (
              props.evidenceOnly && (
                <span className="chat-pill is-source">
                  <button
                    type="button"
                    className="chat-pill-label-btn"
                    onClick={props.onOpenSources}
                  >
                    Sources only
                  </button>
                  <button
                    type="button"
                    aria-label="Reset source focus"
                    onClick={props.onClearSources}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </span>
              )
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
          onChange={(e) => {
            setDismissedForText(null);
            setSkillIndex(0);
            props.onTextChange(e.target.value);
          }}
          onKeyDown={(e) => {
            if (isAutocompleteOpen) {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setDismissedForText(props.text);
                setSkillIndex(0);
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
                (e.key === "Enter" || e.key === "Tab") &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                if (activeSkill) applySkill(activeSkill);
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
              if (!uploadsAllowed) {
                e.preventDefault();
                setUploadNotice(true);
                return;
              }
              props.onAddFiles(Array.from(e.clipboardData.files));
            }
          }}
          placeholder={props.courseTitle ? "Ask about " + props.courseTitle + "…" : "Ask anything about your courses…"}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={isAutocompleteOpen}
          aria-controls={isAutocompleteOpen ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          aria-label="Message"
        />

        {uploadsAllowed && (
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
        )}

        <div className="chat-composer-bar">
          <div className="chat-composer-left">
            <ComposerPlusMenu
              courseTitle={props.courseTitle}
              uploadsAllowed={uploadsAllowed}
              signInHref={props.signInHref}
              study={props.study}
              onToggleStudy={props.onToggleStudy}
              quiz={props.quiz}
              onToggleQuiz={props.onToggleQuiz}
              activeSkillCount={activeSkills.length}
              focusedSourceCount={props.selectedSources.length}
              evidenceOnly={props.evidenceOnly}
              threadFileCount={props.attachments.length}
              onAttachClick={() => fileInputRef.current?.click()}
              onOpenSkills={props.onOpenSkills}
              onOpenSources={props.onOpenSources}
              onOpenFiles={props.onOpenFiles}
              disabled={props.busy}
            />
            <button
              type="button"
              className={
                "chat-sources-chip" +
                (props.selectedSources.length > 0 || props.evidenceOnly ? " is-active" : "")
              }
              onClick={props.onOpenSources}
              disabled={props.busy}
              aria-label={
                props.selectedSources.length > 0
                  ? `Focus on sources (${props.selectedSources.length} selected)`
                  : props.evidenceOnly
                    ? "Focus on sources (sources only)"
                    : "Focus on specific sources"
              }
            >
              <BookOpen size={15} aria-hidden="true" />
              <span>
                {props.selectedSources.length > 0
                  ? `Sources (${props.selectedSources.length})`
                  : props.evidenceOnly
                    ? "Sources (Only)"
                    : "Sources"}
              </span>
            </button>
          </div>

          <div className="chat-composer-right">
            <div className="chat-ring-wrap">
              <button
                ref={ringTriggerRef}
                type="button"
                className={"chat-context-ring " + ringTone}
                popoverTarget={ringPopoverId}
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
                role="dialog"
                aria-label="Conversation memory"
                className="chat-popover chat-ring-popover"
                data-align="end"
              >
                <strong>Conversation memory</strong>
                <p>
                  {Math.round(clampedPct)}% of this chat’s memory window is in
                  use.{" "}
                  {props.hasCompacted
                    ? "Earlier messages were automatically summarized so you can keep going."
                    : "Older turns are summarized automatically when needed."}
                </p>
              </div>
            </div>

            <ModelThinkingPicker
              models={props.models}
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
