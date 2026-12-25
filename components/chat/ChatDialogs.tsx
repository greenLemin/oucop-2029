"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Pencil, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { FormFieldError } from "@/components/ui/form-field-error";
import {
  skillSlug,
  type AttachmentItem,
  type Checkpoint,
  type CourseSource,
  type EmbeddingInfo,
  type Model,
  type Skill,
  type Thread,
} from "./types";

function ModalDialog({
  open,
  title,
  onClose,
  children,
  wide,
  locked = false,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
  locked?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={"chat-dialog" + (wide ? " is-wide" : "")}
      aria-labelledby={titleId}
      closedby={locked ? "none" : "any"}
      onClose={onClose}
      onCancel={(event) => { if (locked) event.preventDefault(); }}
      onClick={(e) => {
        if (!locked && e.target === ref.current) onClose();
      }}
    >
      <div className="chat-dialog-head">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="chat-icon-btn"
          aria-label={"Close " + title}
          disabled={locked}
          onClick={onClose}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="chat-dialog-body" style={{ overscrollBehavior: "contain" }}>
        {children}
      </div>
    </dialog>
  );
}

function RenameThreadForm({
  thread,
  saving,
  onSavingChange,
  onClose,
  onSave,
}: {
  thread: Thread;
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onClose: () => void;
  onSave: (id: string, title: string) => Promise<void>;
}) {
  const [title, setTitle] = useState(thread.title || "");
  const [error, setError] = useState("");
  const errorId = useId();

  return (
    <form
      className="chat-dialog-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (saving || !title.trim()) return;
        onSavingChange(true);
        setError("");
        try {
          await onSave(thread.id, title.trim());
          onClose();
        } catch (error) {
          setError(error instanceof Error ? error.message : "Could not rename the chat.");
        } finally {
          onSavingChange(false);
        }
      }}
    >
      <label className="chat-field">
        <span>Chat title</span>
        <input
          type="text"
          value={title}
          maxLength={120}
          autoFocus
          disabled={saving}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <FormFieldError id={errorId} message={error} className="chat-dialog-error" />
      <div className="chat-dialog-actions">
        <button
          type="button"
          className="chat-btn-secondary"
          disabled={saving}
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          type="submit"
          className="chat-btn-primary"
          disabled={saving || !title.trim()}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

export function RenameThreadDialog({
  thread,
  onClose,
  onSave,
}: {
  thread: Thread | null;
  onClose: () => void;
  onSave: (id: string, title: string) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);

  return (
    <ModalDialog
      open={Boolean(thread)}
      title="Rename chat"
      locked={saving}
      onClose={onClose}
    >
      {thread ? (
        <RenameThreadForm
          key={thread.id}
          thread={thread}
          saving={saving}
          onSavingChange={setSaving}
          onClose={onClose}
          onSave={onSave}
        />
      ) : null}
    </ModalDialog>
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "Delete",
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const errorId = useId();
  const dismiss = () => {
    setError("");
    onClose();
  };
  return (
    <ModalDialog open={open} title={title} locked={busy} onClose={dismiss}>
      <p className="chat-dialog-copy">{message}</p>
      <FormFieldError id={errorId} message={error} className="chat-dialog-error" />
      <div className="chat-dialog-actions">
        <button type="button" className="chat-btn-secondary" disabled={busy} onClick={dismiss}>
          Cancel
        </button>
        <button
          type="button"
          className="chat-btn-danger"
          disabled={busy}
          onClick={async () => {
            if (busy) return;
            setBusy(true);
            setError("");
            try {
              await onConfirm();
              dismiss();
            } catch (error) {
              setError(error instanceof Error ? error.message : "Could not complete this action.");
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Working…" : confirmLabel}
        </button>
      </div>
    </ModalDialog>
  );
}

export function SkillsDialog({
  open,
  onClose,
  skills,
  skillIds,
  threadSkillIds,
  onToggleSkill,
  onToggleThreadSkill,
  onSaveSkill,
  onDeleteSkill,
}: {
  open: boolean;
  onClose: () => void;
  skills: Skill[];
  skillIds: string[];
  threadSkillIds: string[];
  onToggleSkill: (id: string) => void;
  onToggleThreadSkill: (id: string) => void;
  onSaveSkill: (
    data: { name: string; slug: string; description: string; instructions: string },
    editId?: string,
  ) => Promise<void>;
  onDeleteSkill: (skill: Skill) => void;
}) {
  const skillsIdPrefix = useId();
  const [editing, setEditing] = useState<Skill | "new" | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [formError, setFormError] = useState("");
  const [invalidFields, setInvalidFields] = useState<{
    name?: boolean;
    slug?: boolean;
    instructions?: boolean;
  }>({});
  const [saving, setSaving] = useState(false);
  const errorId = useId();
  const errorTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (errorTimerRef.current !== null) {
        window.clearTimeout(errorTimerRef.current);
      }
    };
  }, []);

  const announceFormError = (message: string) => {
    if (errorTimerRef.current !== null) {
      window.clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    if (!message) {
      setFormError("");
      return;
    }
    if (formError === message) {
      setFormError("");
      errorTimerRef.current = window.setTimeout(() => {
        errorTimerRef.current = null;
        setFormError(message);
      }, 0);
    } else {
      setFormError(message);
    }
  };

  const openEditor = (target: Skill | "new") => {
    announceFormError("");
    setInvalidFields({});
    setEditing(target);
    if (target === "new") {
      setName("");
      setSlug("");
      setDescription("");
      setInstructions("");
    } else {
      setName(target.name);
      setSlug(target.slug);
      setDescription(target.description);
      setInstructions(target.instructions);
    }
  };

  return (
    <ModalDialog open={open} title="Skills" locked={saving} onClose={onClose} wide>
      {editing ? (
        <form
          className="chat-dialog-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (saving) return;
            const missingName = !name.trim();
            const missingInstructions = !instructions.trim();
            if (missingName || missingInstructions) {
              setInvalidFields({
                name: missingName,
                instructions: missingInstructions,
              });
              announceFormError("Enter a name and instructions.");
              return;
            }
            const cleanSlug = (slug.trim() || skillSlug(name)).toLowerCase();
            if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(cleanSlug)) {
              setInvalidFields({ slug: true });
              announceFormError(
                "Shortcut must use lowercase letters, numbers, and hyphens.",
              );
              return;
            }
            setSaving(true);
            setInvalidFields({});
            announceFormError("");
            try {
              await onSaveSkill(
                {
                  name: name.trim(),
                  slug: cleanSlug,
                  description: description.trim(),
                  instructions: instructions.trim(),
                },
                editing === "new" ? undefined : editing.id,
              );
              setEditing(null);
            } catch (err) {
              announceFormError((err as Error).message);
            } finally {
              setSaving(false);
            }
          }}
        >
          <label className="chat-field">
            <span>Skill name</span>
            <input
              type="text"
              value={name}
              disabled={saving}
              aria-invalid={invalidFields.name ? "true" : undefined}
              aria-describedby={invalidFields.name ? errorId : undefined}
              onChange={(e) => {
                setName(e.target.value);
                if (editing === "new") {
                  setSlug(skillSlug(e.target.value));
                  if (invalidFields.slug) {
                    setInvalidFields((prev) => ({ ...prev, slug: false }));
                  }
                }
                if (invalidFields.name && e.target.value.trim()) {
                  setInvalidFields((prev) => ({ ...prev, name: false }));
                }
              }}
              placeholder="e.g., Mechanism Breakdown"
            />
          </label>
          <label className="chat-field">
            <span>Shortcut (@ or /)</span>
            <input
              type="text"
              value={slug}
              disabled={saving}
              aria-invalid={invalidFields.slug ? "true" : undefined}
              aria-describedby={invalidFields.slug ? errorId : undefined}
              onChange={(e) => {
                setSlug(e.target.value.toLowerCase());
                if (invalidFields.slug) {
                  setInvalidFields((prev) => ({ ...prev, slug: false }));
                }
              }}
              placeholder="mechanism-breakdown"
            />
          </label>
          <label className="chat-field">
            <span>Short description (optional)</span>
            <input
              type="text"
              value={description}
              disabled={saving}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Step-by-step receptor and pathway summary"
            />
          </label>
          <label className="chat-field">
            <span>Instructions</span>
            <textarea
              rows={4}
              value={instructions}
              disabled={saving}
              aria-invalid={invalidFields.instructions ? "true" : undefined}
              aria-describedby={invalidFields.instructions ? errorId : undefined}
              onChange={(e) => {
                setInstructions(e.target.value);
                if (invalidFields.instructions && e.target.value.trim()) {
                  setInvalidFields((prev) => ({ ...prev, instructions: false }));
                }
              }}
              placeholder="Explain the drug mechanism step-by-step, then summarize key side effects."
            />
          </label>
          <FormFieldError
            id={errorId}
            message={formError}
            className="chat-dialog-error"
          />
          <div className="chat-dialog-actions">
            <button
              type="button"
              className="chat-btn-secondary"
              disabled={saving}
              onClick={() => {
                announceFormError("");
                setInvalidFields({});
                setEditing(null);
              }}
            >
              Back
            </button>
            <button
              type="submit"
              className="chat-btn-primary"
              disabled={saving}
            >
              {saving
                ? "Saving…"
                : editing === "new"
                  ? "Create skill"
                  : "Save changes"}
            </button>
          </div>
        </form>
      ) : (
        <div className="chat-dialog-stack">
          <div className="chat-dialog-subhead">
            <p className="chat-dialog-copy">
              Turn on skills for your next message or keep them active for the
              whole chat. You can also type <code>@</code> or <code>/</code> in
              the message box.
            </p>
            <button
              type="button"
              className="chat-btn-primary"
              onClick={() => openEditor("new")}
            >
              <Plus size={15} aria-hidden="true" />
              <span>New skill</span>
            </button>
          </div>

          {skills.length === 0 ? (
            <p className="chat-dialog-empty">
              No custom skills yet. Create one for reusable study formats like
              flashcard drills, SOAP notes, or mnemonics.
            </p>
          ) : (
            <div className="chat-skill-rows">
              {skills.map((s) => {
                const nameId = `${skillsIdPrefix}-${s.id}-name`;
                const messageToggleId = `${skillsIdPrefix}-${s.id}-message`;
                const chatToggleId = `${skillsIdPrefix}-${s.id}-chat`;
                return (
                <div className="chat-skill-row" key={s.id}>
                  <div className="chat-skill-info">
                    <strong id={nameId}>{s.name}</strong>
                    <span className="chat-skill-tag">@{s.slug}</span>
                    {s.description && <p>{s.description}</p>}
                  </div>
                  <div className="chat-skill-toggles">
                    <label>
                      <input
                        type="checkbox"
                        checked={skillIds.includes(s.id)}
                        onChange={() => onToggleSkill(s.id)}
                        aria-labelledby={`${messageToggleId} ${nameId}`}
                      />
                      <span id={messageToggleId}>This message</span>
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={threadSkillIds.includes(s.id)}
                        onChange={() => onToggleThreadSkill(s.id)}
                        aria-labelledby={`${chatToggleId} ${nameId}`}
                      />
                      <span id={chatToggleId}>This chat</span>
                    </label>
                    <button
                      type="button"
                      className="chat-icon-btn"
                      aria-label={"Edit " + s.name}
                      onClick={() => openEditor(s)}
                    >
                      <Pencil size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="chat-icon-btn is-danger"
                      aria-label={"Delete " + s.name}
                      onClick={() => onDeleteSkill(s)}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </ModalDialog>
  );
}

export function SourcesDialog({
  courseTitle,
  open,
  onClose,
  sources,
  sourceIds,
  evidenceOnly,
  onToggleSource,
  onToggleEvidenceOnly,
  onClear,
}: {
  open: boolean;
  onClose: () => void;
  courseTitle?: string;
  sources: CourseSource[];
  sourceIds: string[];
  evidenceOnly: boolean;
  onToggleSource: (id: string) => void;
  onToggleEvidenceOnly: () => void;
  onClear: () => void;
}) {
  const [query, setQuery] = useState("");
  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<string, CourseSource[]>();
    for (const s of sources) {
      if (
        q &&
        !s.label.toLowerCase().includes(q) &&
        !s.course.toLowerCase().includes(q)
      )
        continue;
      const list = map.get(s.course);
      if (list) list.push(s);
      else map.set(s.course, [s]);
    }
    return Array.from(map.entries());
  }, [sources, query]);

  return (
    <ModalDialog
      open={open}
      title="Focus on specific sources"
      onClose={onClose}
      wide
    >
      <div className="chat-dialog-stack">
        <p className="chat-dialog-copy">
          {courseTitle ? "Tutor searches " + courseTitle + " by default." : "All course materials are searched automatically by default."} Select specific documents to narrow the focus.
        </p>

        <label className="chat-switch-row">
          <input
            type="checkbox"
            checked={evidenceOnly}
            onChange={onToggleEvidenceOnly}
          />
          <span>
            <strong>Sources only</strong>
            <small>
              Answer strictly from selected course materials and attachments
            </small>
          </span>
        </label>

        <div className="chat-search-wrap">
          <Search size={15} className="chat-search-icon" aria-hidden="true" />
          <input
            type="search"
            aria-label="Filter course materials"
            placeholder="Filter documents by name or course…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="chat-source-groups">
          {grouped.length === 0 ? (
            <div
              className="chat-dialog-empty"
              style={{ display: "grid", gap: "0.75rem", justifyItems: "start" }}
            >
              <p style={{ margin: 0 }}>
                {query.trim()
                  ? "No course materials match this filter."
                  : "No course materials available."}
              </p>
              {query.trim() && (
                <button
                  type="button"
                  className="chat-btn-secondary"
                  onClick={() => setQuery("")}
                >
                  Clear filter
                </button>
              )}
            </div>
          ) : (
            grouped.map(([course, items]) => (
              <div className="chat-source-group" key={course}>
                <h3>{course}</h3>
                {items.map((item) => (
                  <label className="chat-source-item" key={item.id}>
                    <input
                      type="checkbox"
                      checked={sourceIds.includes(item.id)}
                      onChange={() => onToggleSource(item.id)}
                    />
                    <span>{item.label}</span>
                  </label>
                ))}
              </div>
            ))
          )}
        </div>

        <div className="chat-dialog-actions">
          {(sourceIds.length > 0 || evidenceOnly) && (
            <button
              type="button"
              className="chat-btn-secondary"
              onClick={onClear}
            >
              {courseTitle ? "Reset to this course" : "Reset to all courses"}
            </button>
          )}
          <button type="button" className="chat-btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}

export function FilesDialog({
  open,
  onClose,
  attachments,
  selectedAttachments,
  onToggleAttachment,
  onRetryExtraction,
  onDeleteAttachment,
}: {
  open: boolean;
  onClose: () => void;
  attachments: AttachmentItem[];
  selectedAttachments: string[];
  onToggleAttachment: (id: string) => void;
  onRetryExtraction: (attachment: AttachmentItem) => Promise<void>;
  onDeleteAttachment: (attachment: AttachmentItem) => void;
}) {
  const [retryingIds, setRetryingIds] = useState<string[]>([]);
  const retryingIdsRef = useRef<Set<string>>(new Set());

  const handleRetry = async (attachment: AttachmentItem) => {
    if (retryingIdsRef.current.has(attachment.id)) return;
    retryingIdsRef.current.add(attachment.id);
    setRetryingIds((prev) =>
      prev.includes(attachment.id) ? prev : [...prev, attachment.id],
    );
    try {
      await onRetryExtraction(attachment);
    } finally {
      retryingIdsRef.current.delete(attachment.id);
      setRetryingIds((prev) => prev.filter((id) => id !== attachment.id));
    }
  };

  return (
    <ModalDialog open={open} title="Chat files" onClose={onClose} wide>
      <div className="chat-dialog-stack">
        <p className="chat-dialog-copy">
          Files uploaded to this chat are searchable automatically. Check any
          file below to explicitly attach it to your next message.
        </p>
        {attachments.length === 0 ? (
          <p className="chat-dialog-empty">No files uploaded to this chat yet.</p>
        ) : (
          <div className="chat-file-rows">
            {attachments.map((a) => {
              const isRetrying = retryingIds.includes(a.id);
              const statusLabel = isRetrying
                ? "Retrying…"
                : a.status === "ready"
                  ? "Ready"
                  : a.status === "failed" || a.status === "error"
                    ? "Extraction failed"
                    : "Processing…";
              return (
                <div className="chat-file-row" key={a.id}>
                  <label className="chat-file-check">
                    <input
                      type="checkbox"
                      checked={selectedAttachments.includes(a.id)}
                      onChange={() => onToggleAttachment(a.id)}
                    />
                    <span>
                      <strong>{a.name}</strong>
                      <small>{statusLabel}</small>
                    </span>
                  </label>
                  <div className="chat-file-actions">
                    {a.status !== "ready" && (
                      <button
                        type="button"
                        className="chat-btn-secondary"
                        disabled={isRetrying}
                        onClick={() => void handleRetry(a)}
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                        <span>{isRetrying ? "Retrying…" : "Retry"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="chat-icon-btn is-danger"
                      aria-label={"Delete " + a.name}
                      disabled={isRetrying}
                      onClick={() => onDeleteAttachment(a)}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="chat-dialog-actions">
          <button type="button" className="chat-btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}

export function SummaryDialog({
  checkpoint,
  onClose,
}: {
  checkpoint: Checkpoint | null;
  onClose: () => void;
}) {
  const parsed = useMemo(() => {
    if (!checkpoint) return null;
    try {
      return JSON.parse(checkpoint.summary) as Record<string, string[]>;
    } catch {
      return null;
    }
  }, [checkpoint]);

  const labels: [string, string][] = [
    ["facts", "Key topics covered"],
    ["studyState", "Study progress"],
    ["decisions", "Decisions & focus"],
    ["openQuestions", "Open questions"],
    ["sourceReferences", "Sources referenced"],
  ];

  return (
    <ModalDialog
      open={Boolean(checkpoint)}
      title="Earlier conversation summary"
      onClose={onClose}
      wide
    >
      {parsed ? (
        <div className="chat-summary-sections">
          {labels.map(([key, heading]) =>
            Array.isArray(parsed[key]) && parsed[key].length > 0 ? (
              <section key={key}>
                <h3>{heading}</h3>
                <ul>
                  {parsed[key].map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              </section>
            ) : null,
          )}
        </div>
      ) : (
        <p className="chat-dialog-copy">{checkpoint?.summary}</p>
      )}
    </ModalDialog>
  );
}

export function ModelStatusDialog({
  open,
  onClose,
  models,
  embedding,
  probingKey,
  onProbe,
}: {
  open: boolean;
  onClose: () => void;
  models: Model[];
  embedding?: EmbeddingInfo;
  probingKey: string | null;
  onProbe: (key: string) => Promise<void>;
}) {
  return (
    <ModalDialog open={open} title="Model status" onClose={onClose} wide>
      <div className="chat-dialog-stack">
        <p className="chat-dialog-copy">
          Owner check for OU LiteLLM availability. Checks can take up to a
          minute per model.
        </p>
        <div className="chat-status-list">
          {models.map((m) => (
            <div className="chat-status-row" key={m.key}>
              <div className="chat-status-info">
                <div className="chat-status-title">
                  <strong>{m.label}</strong>
                  <span className={"chat-status-pill is-" + m.status}>
                    {m.status === "verified"
                      ? "Available"
                      : m.status === "unavailable"
                        ? "Unavailable"
                        : "Unchecked"}
                  </span>
                </div>
                {m.reason && <p className="chat-status-reason">{m.reason}</p>}
              </div>
              <button
                type="button"
                className="chat-btn-secondary"
                disabled={Boolean(probingKey)}
                onClick={() => void onProbe(m.key)}
              >
                {probingKey === m.key ? "Checking…" : "Check"}
              </button>
            </div>
          ))}

          <div className="chat-status-row">
            <div className="chat-status-info">
              <div className="chat-status-title">
                <strong>Semantic search (Embeddings)</strong>
                <span
                  className={
                    "chat-status-pill " +
                    (embedding?.alias ? "is-verified" : "is-unavailable")
                  }
                >
                  {embedding?.alias ? embedding.alias : "Keyword fallback"}
                </span>
              </div>
              {embedding?.reason && (
                <p className="chat-status-reason">{embedding.reason}</p>
              )}
            </div>
            <button
              type="button"
              className="chat-btn-secondary"
              disabled={Boolean(probingKey)}
              onClick={() => void onProbe("embeddings")}
            >
              {probingKey === "embeddings" ? "Checking…" : "Check"}
            </button>
          </div>
        </div>
      </div>
    </ModalDialog>
  );
}
