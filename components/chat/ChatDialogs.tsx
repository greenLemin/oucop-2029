"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Pencil, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useAnnounce } from "@/components/a11y/LiveAnnouncer";
import {
  documentKindLabel,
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
      aria-label={title}
      closedby="any"
      onClose={onClose}
      onCancel={(event) => { if (locked) event.preventDefault(); }}
      onClick={(e) => {
        if (!locked && e.target === ref.current) onClose();
      }}
    >
      <div className="chat-dialog-head">
        <h3>{title}</h3>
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
  onClose,
  onSave,
}: {
  thread: Thread;
  onClose: () => void;
  onSave: (id: string, title: string) => Promise<void>;
}) {
  const [title, setTitle] = useState(thread.title || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  return (
    <form
      className="chat-dialog-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (saving || !title.trim()) return;
        setSaving(true);
        setError("");
        try {
          await onSave(thread.id, title.trim());
          onClose();
        } catch (error) {
          setError(error instanceof Error ? error.message : "Could not rename the chat.");
        } finally {
          setSaving(false);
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
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      {error && <p className="chat-dialog-error" role="alert">{error}</p>}
      <div className="chat-dialog-actions">
        <button type="button" className="chat-btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button
          type="submit"
          className="chat-btn-primary"
          disabled={saving || !title.trim()}
        >
          Save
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
  return (
    <ModalDialog open={Boolean(thread)} title="Rename chat" onClose={onClose}>
      {thread ? (
        <RenameThreadForm
          key={thread.id}
          thread={thread}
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
  const dismiss = () => {
    setError("");
    onClose();
  };
  return (
    <ModalDialog open={open} title={title} locked={busy} onClose={dismiss}>
      <p className="chat-dialog-copy">{message}</p>
      {error && <p className="chat-dialog-error" role="alert">{error}</p>}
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
  readOnly = false,
  signInHref,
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
  readOnly?: boolean;
  signInHref?: string;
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
  const announce = useAnnounce();
  const [editing, setEditing] = useState<Skill | "new" | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const errorId = "skills-form-error";

  const reportFormError = (message: string) => {
    setFormError(message);
    if (message) announce(message, "assertive");
  };

  const nameInvalid = Boolean(formError) && !name.trim();
  const instructionsInvalid = Boolean(formError) && !instructions.trim();
  const slugInvalid =
    Boolean(formError) &&
    Boolean(name.trim() && instructions.trim()) &&
    !/^[a-z0-9][a-z0-9-]{0,39}$/.test((slug.trim() || skillSlug(name)).toLowerCase());

  const openEditor = (target: Skill | "new") => {
    setFormError("");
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
    <ModalDialog open={open} title="Skills" onClose={onClose} wide>
      {editing ? (
        <form
          className="chat-dialog-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!name.trim() || !instructions.trim()) {
              reportFormError("Enter a name and instructions.");
              return;
            }
            const cleanSlug = (slug.trim() || skillSlug(name)).toLowerCase();
            if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(cleanSlug)) {
              reportFormError(
                "Shortcut must use lowercase letters, numbers, and hyphens.",
              );
              return;
            }
            setSaving(true);
            setFormError("");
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
              reportFormError((err as Error).message);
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
              aria-invalid={nameInvalid ? true : undefined}
              aria-describedby={nameInvalid ? errorId : undefined}
              onChange={(e) => {
                setName(e.target.value);
                if (editing === "new") setSlug(skillSlug(e.target.value));
              }}
              placeholder="e.g., Mechanism Breakdown"
            />
          </label>
          <label className="chat-field">
            <span>Shortcut (@ or /)</span>
            <input
              type="text"
              value={slug}
              aria-invalid={slugInvalid ? true : undefined}
              aria-describedby={slugInvalid ? errorId : undefined}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              placeholder="mechanism-breakdown"
            />
          </label>
          <label className="chat-field">
            <span>Short description (optional)</span>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Step-by-step receptor and pathway summary"
            />
          </label>
          <label className="chat-field">
            <span>Instructions</span>
            <textarea
              rows={4}
              value={instructions}
              aria-invalid={instructionsInvalid ? true : undefined}
              aria-describedby={instructionsInvalid ? errorId : undefined}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Explain the drug mechanism step-by-step, then summarize key side effects."
            />
          </label>
          {formError && <p id={errorId} className="chat-dialog-error">{formError}</p>}
          <div className="chat-dialog-actions">
            <button
              type="button"
              className="chat-btn-secondary"
              onClick={() => setEditing(null)}
            >
              Back
            </button>
            <button
              type="submit"
              className="chat-btn-primary"
              disabled={saving}
            >
              {editing === "new" ? "Create skill" : "Save changes"}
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
            {readOnly ? (
              signInHref ? (
                <a className="chat-btn-primary" href={signInHref} target="_top">
                  Sign in to create skills
                </a>
              ) : null
            ) : (
              <button
                type="button"
                className="chat-btn-primary"
                onClick={() => openEditor("new")}
              >
                <Plus size={15} aria-hidden="true" />
                <span>New skill</span>
              </button>
            )}
          </div>

          {skills.length === 0 ? (
            <p className="chat-dialog-empty">
              No custom skills yet. Create one for reusable study formats like
              flashcard drills, SOAP notes, or mnemonics.
            </p>
          ) : (
            <div className="chat-skill-rows">
              {skills.map((s) => (
                <div className="chat-skill-row" key={s.id}>
                  <div className="chat-skill-info">
                    <strong>{s.name}</strong>
                    <span className="chat-skill-tag">@{s.slug}</span>
                    {s.description && <p>{s.description}</p>}
                  </div>
                  <div className="chat-skill-toggles">
                    <label>
                      <input
                        type="checkbox"
                        checked={skillIds.includes(s.id)}
                        onChange={() => onToggleSkill(s.id)}
                      />
                      <span>This message</span>
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={threadSkillIds.includes(s.id)}
                        onChange={() => onToggleThreadSkill(s.id)}
                      />
                      <span>This chat</span>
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
              ))}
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
  onBatchToggleSources,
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
  onBatchToggleSources: (ids: string[], selected: boolean) => void;
  onToggleEvidenceOnly: () => void;
  onClear: () => void;
}) {
  const [query, setQuery] = useState("");
  const selectedSet = useMemo(() => new Set(sourceIds), [sourceIds]);
  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<string, CourseSource[]>();
    for (const s of sources) {
      if (
        q &&
        !s.label.toLowerCase().includes(q) &&
        !s.course.toLowerCase().includes(q) &&
        !documentKindLabel(s.kind).toLowerCase().includes(q)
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
            placeholder="Filter documents by name, type, or course…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="chat-source-groups">
          {grouped.length === 0 ? (
            <p className="chat-dialog-empty">No matching sources.</p>
          ) : (
            grouped.map(([course, items]) => {
              const visibleIds = items.map((item) => item.id);
              const selectedCount = items.filter((item) =>
                selectedSet.has(item.id),
              ).length;
              const allSelected =
                items.length > 0 && selectedCount === items.length;
              return (
                <div className="chat-source-group" key={course}>
                  <div className="chat-source-group-head">
                    <h4>{course}</h4>
                    <div className="chat-source-group-actions">
                      <button
                        type="button"
                        className="chat-source-bulk-btn"
                        disabled={allSelected}
                        aria-label={`Select all visible sources in ${course}`}
                        onClick={() => onBatchToggleSources(visibleIds, true)}
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        className="chat-source-bulk-btn"
                        disabled={selectedCount === 0}
                        aria-label={`Clear visible sources in ${course}`}
                        onClick={() => onBatchToggleSources(visibleIds, false)}
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                  {items.map((item) => {
                    const kindLabel = documentKindLabel(item.kind);
                    return (
                      <label className="chat-source-item" key={item.id}>
                        <input
                          type="checkbox"
                          checked={selectedSet.has(item.id)}
                          onChange={() => onToggleSource(item.id)}
                        />
                        <span className="chat-source-label">{item.label}</span>
                        {(kindLabel || typeof item.pages === "number") && (
                          <span className="chat-source-meta">
                            {kindLabel && (
                              <span className="chat-source-badge">
                                {kindLabel}
                              </span>
                            )}
                            {typeof item.pages === "number" && (
                              <span className="chat-source-pages">
                                {item.pages} {item.pages === 1 ? "p." : "pp."}
                              </span>
                            )}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              );
            })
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
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const retry = async (attachment: AttachmentItem) => {
    if (retryingId) return;
    setRetryingId(attachment.id);
    try {
      await onRetryExtraction(attachment);
    } finally {
      setRetryingId((current) => (current === attachment.id ? null : current));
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
              const isReady = a.status === "ready";
              const isProcessing =
                retryingId === a.id ||
                a.status === "processing" ||
                a.status === "uploading";
              const isFailed = !isReady && !isProcessing;
              const statusLabel = isReady
                ? "Ready"
                : isProcessing
                  ? "Processing…"
                  : a.status === "failed" || a.status === "error"
                    ? "Extraction failed"
                    : "Extraction incomplete";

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
                      <small className={isFailed ? "chat-file-status-error" : undefined}>
                        {statusLabel}
                      </small>
                    </span>
                  </label>
                  <div className="chat-file-actions">
                    {isFailed && (
                      <button
                        type="button"
                        className="chat-btn-secondary"
                        disabled={Boolean(retryingId)}
                        onClick={() => void retry(a)}
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                        <span>Retry</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="chat-icon-btn is-danger"
                      aria-label={"Delete " + a.name}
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
                <h4>{heading}</h4>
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
  const announce = useAnnounce();
  const lastProbedKey = useRef<string | null>(null);

  useEffect(() => {
    if (probingKey) {
      lastProbedKey.current = probingKey;
      return;
    }
    const key = lastProbedKey.current;
    if (!key || !open) return;
    lastProbedKey.current = null;
    if (key === "embeddings") {
      const status = embedding?.alias
        ? `Semantic search available (${embedding.alias})`
        : "Semantic search using keyword fallback";
      announce(embedding?.reason ? `${status}. ${embedding.reason}` : `${status}.`, "polite");
      return;
    }
    const model = models.find((item) => item.key === key);
    if (!model) return;
    const status =
      model.status === "verified"
        ? "Available"
        : model.status === "unavailable"
          ? "Unavailable"
          : "Unchecked";
    announce(model.reason ? `${model.label}: ${status}. ${model.reason}` : `${model.label}: ${status}.`, "polite");
  }, [probingKey, models, embedding, open, announce]);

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
