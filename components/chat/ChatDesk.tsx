"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useStudy } from "../finals/useStudy";
import { initialPreferences } from "@/lib/chat/study";
import { StudyOptions } from "./StudyOptions";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  Lightbulb,
  ListChecks,
  Layers,
  Menu,
  PanelLeftOpen,
  SquarePen,
  X,
} from "lucide-react";
import { accountSignInPath } from "@/lib/account-links";
import { courseApi, courseLink } from "@/lib/finals/links";
import { TutorArchive } from "./TutorArchive";
import { loadTutorContext, type TutorCourse } from "./tutorContext";
import { noteGuestTutorActivity, syncGuestTutor } from "./tutorSync";
import { useIsMobile } from "@/hooks/use-mobile";
import { AppearanceControl } from "@/components/finals/Appearance";
import { uploadExtraction, videoDuration } from "./extract";
import { uploadFile, clearUpload } from "./upload";
import { ChatSidebar } from "./ChatSidebar";
import { ChatMessageList } from "./ChatMessageList";
import { ChatComposer } from "./ChatComposer";
import {
  ConfirmDialog,
  FilesDialog,
  ModelStatusDialog,
  RenameThreadDialog,
  SkillsDialog,
  SourcesDialog,
  SummaryDialog,
} from "./ChatDialogs";
import type {
  AttachmentItem,
  BranchRef,
  Checkpoint,
  CourseSource,
  EmbeddingInfo,
  Message,
  MessageUsage,
  Model,
  Skill,
  Thread,
} from "./types";
import "./chat.css";
import "katex/dist/katex.min.css";
import "highlight.js/styles/github.css";

export function ChatDesk({ owner, tutor }: { owner: boolean; tutor?: TutorCourse }) {
  const apiBase = tutor ? courseApi(tutor.id) + "/tutor-chat" : "/api/chat";
  const courseHref = tutor ? courseLink(tutor.id) : undefined;
  const reviewHref = tutor?.attempt
    ? courseHref +
      "?attempt=" +
      encodeURIComponent(tutor.attempt) +
      (tutor.question ? "&question=" + encodeURIComponent(tutor.question) : "")
    : undefined;
  const [studyContext, setStudyContext] = useState<Message["studyContext"]>();
  const [loadingContext, setLoadingContext] = useState(
    Boolean(tutor?.question || tutor?.focus),
  );
  const handoff = useRef(true);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [current, setCurrent] = useState<Thread | null>(null);
  const selectedThread = useRef("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [branches, setBranches] = useState<BranchRef[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [embeddingInfo, setEmbeddingInfo] = useState<EmbeddingInfo>();
  useEffect(() => {
    const viewport = window.visualViewport;
    const fit = () =>
      document.documentElement.style.setProperty(
        "--chat-height",
        (viewport?.height ?? window.innerHeight) + "px",
      );
    fit();
    viewport?.addEventListener("resize", fit);
    return () => {
      viewport?.removeEventListener("resize", fit);
      document.documentElement.style.removeProperty("--chat-height");
    };
  }, []);
  const [desktopHistoryCollapsed, setDesktopHistoryCollapsed] = useState(false);
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const isMobile = useIsMobile();
  const mobileHistoryButton = useRef<HTMLButtonElement>(null);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [failedId, setFailedId] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [study, setStudy] = useState(false);
  const desk = useStudy(tutor?.id ?? "");
  const [preferences, setPreferences] = useState(() =>
    initialPreferences(tutor?.mode),
  );
  const [ocr, setOcr] = useState(false);
  const quiz = preferences.mode === "quiz";
  const [sources, setSources] = useState<CourseSource[]>([]);
  const [sourceIds, setSourceIds] = useState<string[]>(
    () => tutor?.documents?.map((d) => tutor.id + ":" + d.id) ?? [],
  );
  const [evidenceOnly, setEvidenceOnly] = useState(
    Boolean(tutor?.documents?.length),
  );
  const [skills, setSkills] = useState<Skill[]>([]);
  const [skillIds, setSkillIds] = useState<string[]>([]);
  const [threadSkillIds, setThreadSkillIds] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, number>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [selectedAttachments, setSelectedAttachments] = useState<string[]>([]);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [older, setOlder] = useState(false);
  const [liveReasoning, setLiveReasoning] = useState("");
  const [liveSummary, setLiveSummary] = useState("");
  const [liveUsage, setLiveUsage] = useState<MessageUsage | null>(null);

  const [renameTarget, setRenameTarget] = useState<Thread | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<
    | { kind: "thread"; thread: Thread }
    | { kind: "skill"; skill: Skill }
    | { kind: "file"; file: AttachmentItem }
    | null
  >(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [modelStatusOpen, setModelStatusOpen] = useState(false);
  const [probingKey, setProbingKey] = useState<string | null>(null);
  const [summaryCheckpoint, setSummaryCheckpoint] = useState<Checkpoint | null>(
    null,
  );

  const abortRef = useRef<AbortController | null>(null);
  const runRef = useRef<string | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const thinkingStartRef = useRef<number | null>(null);
  const thinkingSecondsMap = useRef<Map<string, number>>(new Map());

  const api = async (path: string, options?: RequestInit) => {
    if (tutor?.signedIn && (path.startsWith("/threads?") || path === "/skills"))
      await syncGuestTutor().catch((e) => setError((e as Error).message));
    const r = await fetch(apiBase + path, options);
    if (
      r.ok &&
      tutor &&
      !tutor.signedIn &&
      options?.method === "POST" &&
      (path === "/threads" || path === "/skills")
    )
      noteGuestTutorActivity();
    const d = r.status === 204 ? {} : ((await r.json()) as any);
    if (!r.ok) throw Error(d.error || "Request failed");
    return d;
  };

  const jsonReq = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  useEffect(() => {
    if (!tutor) return;
    let active = true;
    void loadTutorContext(tutor)
      .then((context) => {
        if (!active || !handoff.current) return;
        if (context) {
          setStudyContext({
            label: context.label.slice(0, 180),
            context: context.context,
          });
          setText((draft) => draft || context.prompt);
        } else if (tutor.focus === "plan") {
          setText(
            (draft) =>
              draft || "Help me build a study plan for " + tutor.title + ".",
          );
        }
      })
      .catch((cause) => {
        if (active && handoff.current) setError((cause as Error).message);
      })
      .finally(() => {
        if (active) setLoadingContext(false);
      });
    return () => {
      active = false;
    };
  }, [tutor]);

  function resetDraft() {
    handoff.current = false;
    setStudyContext(undefined);
    setText("");
    setEditing(null);
    setFiles([]);
    setSkillIds([]);
    setSourceIds([]);
    setEvidenceOnly(false);
    setPreferences(initialPreferences());
    setAnswers({});
    setError("");
    setLiveUsage(null);
  }

  const refresh = async () => {
    try {
      setThreads((await api("/threads?q=" + encodeURIComponent(search))).threads);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const applyThinkingSeconds = (list: Message[]) =>
    list.map((m) => {
      const secs = thinkingSecondsMap.current.get(m.id);
      return secs ? { ...m, thinkingSeconds: secs } : m;
    });

  const open = async (id: string, switching = false) => {
    try {
      selectedThread.current = id;
      const d = await api("/threads/" + id);
      if (selectedThread.current !== id) return;
      if (switching) resetDraft();
      setCurrent(d.thread);
      setThreadSkillIds(d.thread.threadSkillIds || []);
      setMessages(applyThinkingSeconds(d.messages));
      setBranches(d.branches || []);
      setCheckpoints(d.checkpoints || []);
      setOlder(Boolean(d.older));
      setLiveReasoning("");
      setLiveSummary("");
      setLiveUsage(null);
      setAttachments(d.attachments || []);
      setSelectedAttachments([]);
      try {
        setAnswers(JSON.parse(localStorage.getItem("p2.quiz." + id) ?? "{}") ?? {});
      } catch {
        setAnswers({});
      }
      return d.messages as Message[];
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const reconcile = useEffectEvent((id: string) => open(id));
  const last = messages.at(-1);
  useEffect(() => {
    if (!current || busy || last?.status !== "pending") return;
    const timer = setTimeout(() => void reconcile(current.id), 4500);
    return () => clearTimeout(timer);
  }, [current, busy, last]);

  const loadModels = async (preferKey?: string) => {
    const d = await api("/models");
    const next = d.models as Model[];
    setModels(next);
    setEmbeddingInfo(d.embedding);
    const currentValid = next.find(
      (x) => x.key === (preferKey ?? model) && x.status === "verified",
    );
    const fallback = next.find((x) => x.status === "verified");
    const chosen = currentValid ?? fallback;
    if (chosen) {
      setModel(chosen.key);
      setEffort((prev) => (chosen.efforts.includes(prev) ? prev : "auto"));
    }
  };

  const readInitial = useEffectEvent((path: string) => api(path));
  const openSaved = useEffectEvent((id: string) => open(id));
  useEffect(() => {
    let active = true;
    const timer = setTimeout(
      () =>
        void readInitial("/threads?q=" + encodeURIComponent(search))
          .then((d) => {
            if (active) setThreads(d.threads);
          })
          .catch((e) => {
            if (active) setError((e as Error).message);
          }),
      search ? 200 : 0,
    );
    return () => {
      clearTimeout(timer);
      active = false;
    };
  }, [search]);

  useEffect(() => {
    let active = true;
    const thread = tutor?.thread;
    if (thread && /^[a-zA-Z0-9_-]{1,100}$/.test(thread))
      queueMicrotask(() => {
        if (active) void openSaved(thread);
      });
    void readInitial("/models")
      .then((d) => {
        if (!active) return;
        const next = d.models as Model[];
        setModels(next);
        setEmbeddingInfo(d.embedding);
        const chosen = next.find((x) => x.status === "verified");
        if (chosen) {
          setModel(chosen.key);
          setEffort("auto");
        }
      })
      .catch((e) => {
        if (active) setError((e as Error).message);
      });
    void readInitial("/sources")
      .then((d) => {
        if (active) setSources(d.sources);
      })
      .catch(() => {});
    void readInitial("/skills")
      .then((d) => {
        if (active) setSkills(d.skills);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [tutor]);

  const create = (archived?: string) => {
    if (busy) return;
    resetDraft();
    if (archived)
      setStudyContext({ label: "Earlier tutor chat", context: archived });
    selectedThread.current = "";
    setCurrent(null);
    setThreadSkillIds([]);
    setMessages([]);
    setBranches([]);
    setCheckpoints([]);
    setAttachments([]);
    setSelectedAttachments([]);
    setOlder(false);
    setError("");
    setMobileHistoryOpen(false);
    setFocusSignal((n) => n + 1);
  };

  const send = async (extra: Record<string, unknown> = {}) => {
    if (
      busy ||
      loadingContext ||
      last?.status === "pending" ||
      (!text.trim() &&
        !files.length &&
        !selectedAttachments.length &&
        !quiz &&
        !extra.regenerateId &&
        !extra.quizFromId &&
        !extra.drillQuizId)
    )
      return;
    let thread = current;
    setBusy(true);
    setError("");
    setStatus("Sending…");
    setFailedId("");
    const controller = new AbortController();
    abortRef.current = controller;
    let activeAssistantId = "";
    let flush = () => {};
    let frame = 0;
    const prompt = text;
    const direct = !extra.regenerateId && !extra.quizFromId && !extra.drillQuizId;
    try {
      if (!thread) {
        const d = await api(
          "/threads",
          jsonReq({ title: studyContext?.label.slice(0, 120) }),
        );
        thread = d.thread;
        setCurrent(thread);
      }
      if (!thread) return;
      controller.signal.throwIfAborted();
      setError("");
      setLiveReasoning("");
      setLiveSummary("");
      setLiveUsage(null);
      thinkingStartRef.current = null;
      if (files.length) setStatus("Uploading files…");
      const uploaded: string[] = [];
      for (const f of files) {
        controller.signal.throwIfAborted();
        const duration = await videoDuration(f);
        const attachmentId = await uploadFile(thread.id, f, duration, apiBase);
        uploaded.push(attachmentId);
        setStatus("Reading " + f.name + "…");
        await uploadExtraction(thread.id, attachmentId, f, apiBase, {
          ocr,
          progress: setStatus,
        });
      }
      if (uploaded.length)
        setSelectedAttachments([...selectedAttachments, ...uploaded]);
      setFiles([]);
      setStatus("Preparing response…");
      controller.signal.throwIfAborted();
      const r = await fetch(apiBase + "/threads/" + thread.id + "/runs", {
        ...jsonReq({
          id: crypto.randomUUID(),
          text: direct ? prompt || undefined : undefined,
          studyContext: direct ? studyContext : undefined,
          model,
          effort,
          study,
          quiz,
          preferences,
          skillIds,
          threadSkillIds,
          sourceIds: extra.regenerateId && !sourceIds.length ? undefined : sourceIds,
          attachmentIds:
            extra.regenerateId && !selectedAttachments.length && !uploaded.length
              ? undefined
              : [...selectedAttachments, ...uploaded],
          evidenceOnly:
            extra.regenerateId && !sourceIds.length && !evidenceOnly
              ? undefined
              : evidenceOnly,
          ...extra,
        }),
        signal: controller.signal,
      });
      if (!r.ok) {
        const d = (await r.json()) as any;
        throw Error(d.error || "Could not start response");
      }
      if (!r.body) throw Error("Streaming unavailable");
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let pending = "",
        reason = "",
        summary = "";
      flush = () => {
        cancelAnimationFrame(frame);
        frame = 0;
        if (pending) {
          const chunk = pending;
          pending = "";
          setMessages((m) =>
            m.map((x) =>
              x.id === activeAssistantId ? { ...x, text: x.text + chunk } : x,
            ),
          );
        }
        if (reason) {
          const chunk = reason;
          reason = "";
          setLiveReasoning((x) => x + chunk);
        }
        if (summary) {
          const chunk = summary;
          summary = "";
          setLiveSummary((x) => x + chunk);
        }
      };
      const schedule = () => {
        if (!frame) frame = requestAnimationFrame(flush);
      };
      let ended = false;
      while (true) {
        const packet = await reader.read().catch((error) => {
          if (controller.signal.aborted || !activeAssistantId) throw error;
          return { value: undefined, done: true };
        });
        if (packet.done) break;
        buffer = (buffer + decoder.decode(packet.value, { stream: true })).replace(
          /\r\n/g,
          "\n",
        );
        let i: number;
        while ((i = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          const event = block.match(/^event: (.+)$/m)?.[1];
          const raw = block.match(/^data: (.+)$/m)?.[1];
          if (!raw) continue;
          const d = JSON.parse(raw);
          if (event === "start") {
            runRef.current = d.runId;
            activeAssistantId = d.assistantId;
            const updated = { ...thread, title: d.title ?? thread.title };
            setCurrent(updated);
            setThreads((list) =>
              [updated, ...list.filter((t) => t.id !== updated.id)].sort(
                (a, b) => Number(b.pinned) - Number(a.pinned),
              ),
            );
            if (direct) {
              setText((value) => (value === prompt ? "" : value));
              setEditing(null);
              setStudyContext(undefined);
              setMessages((m) => [
                ...m,
                { id: d.userId, role: "user", text: prompt, studyContext },
                { id: d.assistantId, role: "assistant", text: "" },
              ]);
            } else {
              setMessages((m) => [
                ...m,
                { id: d.assistantId, role: "assistant", text: "" },
              ]);
            }
          }
          if (event === "delta") {
            setStatus("");
            if (
              thinkingStartRef.current &&
              activeAssistantId &&
              !thinkingSecondsMap.current.has(activeAssistantId)
            ) {
              thinkingSecondsMap.current.set(
                activeAssistantId,
                Math.max(
                  1,
                  Math.round((Date.now() - thinkingStartRef.current) / 1000),
                ),
              );
            }
            pending += d.text;
            schedule();
          }
          if (event === "status") {
            const label =
              d.text === "Older turns compacted" ||
              d.text === "Compacting older turns"
                ? "Summarizing earlier messages…"
                : d.text;
            setStatus(label);
          }
          if (event === "reasoning") {
            if (!thinkingStartRef.current) {
              thinkingStartRef.current = Date.now();
            }
            if (d.summary) summary += d.text;
            else reason += d.text;
            schedule();
          }
          if (event === "usage") setLiveUsage(d);
          if (event === "error" || event === "done") {
            flush();
            ended = true;
          }
          if (event === "error") {
            setFailedId(activeAssistantId);
            setError(d.error);
            setMessages((list) =>
              list.map((x) =>
                x.id === activeAssistantId ? { ...x, status: "interrupted" } : x,
              ),
            );
          }
          if (event === "done") {
            const secs = thinkingSecondsMap.current.get(d.message.id);
            setMessages((m) =>
              m.map((x, j) =>
                j === m.length - 1
                  ? { ...d.message, ...(secs ? { thinkingSeconds: secs } : {}) }
                  : x,
              ),
            );
          }
        }
      }
      // The host can close a stream after the final save but before delivering
      // the done event. Reconcile this exact reply before suggesting a retry.
      flush();
      // Extracted text and native media are usable immediately. Do not
      // compete with the first answer for a provider slot during upload.
      if (ended && uploaded.length) {
        const path = "/threads/" + thread.id + "/index";
        void (async () => {
          for (const id of uploaded) {
            for (let page = 0; page < 20; page++) {
              const result = await api(path, jsonReq({ id }));
              if (!result.more) break;
            }
          }
        })().catch(() => {
          /* Full-text retrieval remains available. */
        });
      }
      if (
        ended &&
        direct &&
        !extra.editId &&
        !uploaded.length &&
        !checkpoints.length &&
        !search &&
        !controller.signal.aborted
      ) {
        setLiveReasoning("");
        setLiveSummary("");
        setSelectedAttachments([]);
        setLiveUsage(null);
        return;
      }
      const saved = await open(thread.id);
      if (
        !ended &&
        saved &&
        !saved.some(
          (message) =>
            message.id === activeAssistantId && message.status === "complete",
        )
      ) {
        setFailedId(activeAssistantId);
        setError("Connection lost before the reply finished.");
      }
      await refresh();
    } catch (e) {
      flush();
      if ((e as Error).name !== "AbortError") {
        setFailedId(activeAssistantId);
        if (activeAssistantId)
          setMessages((list) =>
            list.map((m) =>
              m.id === activeAssistantId ? { ...m, status: "interrupted" } : m,
            ),
          );
        setError((e as Error).message);
      } else if (thread && activeAssistantId) {
        setMessages((list) =>
          list.map((x) =>
            x.id === activeAssistantId ? { ...x, status: "cancelled" } : x,
          ),
        );
      }
    } finally {
      setBusy(false);
      setStatus("");
      abortRef.current = null;
      runRef.current = null;
    }
  };

  const stop = () => {
    const controller = abortRef.current;
    if (current && runRef.current) {
      setStatus("Stopping…");
      void api("/threads/" + current.id + "/runs/" + runRef.current, {
        method: "DELETE",
      })
        .catch(() =>
          setError(
            "Couldn’t confirm the stop. Reopen this chat to check the saved reply.",
          ),
        )
        .finally(() => controller?.abort());
    } else controller?.abort();
  };

  const toggle = (id: string, values: string[], set: (v: string[]) => void) =>
    set(values.includes(id) ? values.filter((x) => x !== id) : [...values, id]);

  const draftEstimate =
    Math.ceil(text.length / 3.5) +
    files.reduce(
      (total, item) => total + Math.min(2400, Math.ceil(item.size / 768)),
      0,
    );
  const lastReported = messages.findLast((m) => m.usage)?.usage;
  const contextLimit =
    liveUsage?.context ??
    models.find((item) => item.key === model)?.context ??
    1_000_000;
  const consumption =
    liveUsage?.input ??
    (lastReported?.input ?? 0) + (lastReported?.output ?? 0) + draftEstimate;
  const contextPercent = contextLimit ? (consumption / contextLimit) * 100 : 0;

  const canSend =
    !loadingContext &&
    last?.status !== "pending" &&
    (Boolean(text.trim()) ||
      files.length > 0 ||
      selectedAttachments.length > 0 ||
      quiz) &&
    Boolean(model) &&
    models.find((m) => m.key === model)?.status === "verified";

  const hasVerifiedModel = models.some((m) => m.status === "verified");
  const mobileOpen = isMobile && mobileHistoryOpen;

  return (
    <main
      className={
        "chat-shell" +
        (desktopHistoryCollapsed ? " is-sidebar-collapsed" : "") +
        (mobileOpen ? " is-mobile-sidebar-open" : "")
      }
      id="main-content"
    >
      <ChatSidebar
        busy={busy}
        backHref={courseHref}
        open={!desktopHistoryCollapsed || mobileOpen}
        mobileOpen={mobileOpen}
        onClose={() => {
          if (mobileOpen) {
            setMobileHistoryOpen(false);
            requestAnimationFrame(() => mobileHistoryButton.current?.focus());
          } else setDesktopHistoryCollapsed(true);
        }}
        threads={threads}
        currentId={current?.id}
        search={search}
        onSearchChange={setSearch}
        onNewChat={() => void create()}
        onOpenThread={(id) => void open(id, true)}
        onPin={async (t) => {
          try {
            await api("/threads/" + t.id, {
              ...jsonReq({ pinned: !t.pinned }),
              method: "PATCH",
            });
            await refresh();
          } catch (e) {
            setError((e as Error).message);
          }
        }}
        onRequestRename={(t) => setRenameTarget(t)}
        onRequestDelete={(t) => setConfirmDelete({ kind: "thread", thread: t })}
        owner={owner}
        models={models}
        onOpenModelStatus={() => setModelStatusOpen(true)}
      >
        {tutor && (
          <>
            {reviewHref && (
              <a className="chat-status-btn" href={reviewHref}>
                Return to practice session
              </a>
            )}
            <TutorArchive
              course={tutor.id}
              signedIn={tutor.signedIn}
              onContinue={create}
            />
            {!tutor.signedIn && (
              <a
                className="chat-status-btn"
                href={accountSignInPath(courseHref + "?view=tutor")}
                target="_top"
              >
                Sign in to sync chats
              </a>
            )}
          </>
        )}
      </ChatSidebar>

      <section
        className={"chat-main" + (!messages.length ? " is-empty" : "")}
        inert={mobileOpen}
      >
        <header className="chat-topbar">
          <div className="chat-topbar-left">
            <button
              type="button"
              className="chat-icon-btn chat-open-sidebar-mobile"
              ref={mobileHistoryButton}
              aria-label="Open chats"
              aria-expanded={mobileOpen}
              aria-controls="chat-history"
              onClick={() => setMobileHistoryOpen(true)}
            >
              <Menu size={19} aria-hidden="true" />
            </button>
            {desktopHistoryCollapsed && (
              <button
                type="button"
                className="chat-icon-btn chat-open-sidebar-desktop"
                aria-label="Show sidebar"
                title="Show sidebar"
                aria-expanded={!desktopHistoryCollapsed}
                aria-controls="chat-history"
                onClick={() => setDesktopHistoryCollapsed(false)}
              >
                <PanelLeftOpen size={18} aria-hidden="true" />
              </button>
            )}
            {tutor && (
              <a href={courseHref} className="chat-course-link" title={tutor.title}>
                {tutor.title}
              </a>
            )}
            {current ? (
              <button
                type="button"
                className="chat-title-btn"
                title="Rename chat"
                onClick={() => setRenameTarget(current)}
              >
                <span>{current.title || "New chat"}</span>
              </button>
            ) : (
              <h1 className="chat-topbar-title">{tutor ? "Tutor" : "Study chat"}</h1>
            )}
          </div>

          <div className="chat-topbar-right">
            {(isMobile || desktopHistoryCollapsed) && <AppearanceControl />}
            {(isMobile || desktopHistoryCollapsed) && (
              <button
                type="button"
                className="chat-icon-btn"
                disabled={busy}
                aria-label="New chat"
                title="New chat"
                onClick={() => void create()}
              >
                <SquarePen size={18} aria-hidden="true" />
              </button>
            )}
          </div>
        </header>

        {models.length > 0 && !hasVerifiedModel && (
          <div className="chat-setup-notice" role="status">
            <span>
              No AI model is currently ready.{" "}
              {owner
                ? "Run a quick check in Model status to enable chat."
                : "Ask the site owner to check model access."}
            </span>
            {owner && (
              <button
                type="button"
                className="chat-btn-secondary"
                onClick={() => setModelStatusOpen(true)}
              >
                Model status
              </button>
            )}
          </div>
        )}

        <ChatMessageList
          failedId={failedId}
          error={error}
          library={
            tutor && current
              ? {
                  ...desk,
                  href:
                    courseHref +
                    "?view=tutor&thread=" +
                    encodeURIComponent(current.id),
                  review: courseHref + "?view=review",
                }
              : undefined
          }
          onFollow={(prompt) => {
            setPreferences(initialPreferences());
            setText(prompt);
          }}
          tutor={tutor}
          contextLabel={studyContext?.label}
          messages={messages}
          branches={branches}
          checkpoints={checkpoints}
          older={older}
          busy={busy}
          liveReasoning={liveReasoning}
          liveSummary={liveSummary}
          answers={answers}
          onAnswerChange={(questionId, choice) =>
            setAnswers((prev) => {
              const next = { ...prev, [questionId]: choice };
              try {
                if (current)
                  localStorage.setItem(
                    "p2.quiz." + current.id,
                    JSON.stringify(next),
                  );
              } catch {}
              return next;
            })
          }
          onGradeQuiz={async (quizId, questionIds) => {
            if (!current) return;
            await api(
              "/threads/" + current.id + "/quizzes/" + quizId + "/attempts",
              jsonReq({
                answers: Object.fromEntries(
                  questionIds
                    .filter((id) => answers[id] !== undefined)
                    .map((id) => [id, answers[id]]),
                ),
              }),
            );
            await open(current.id);
          }}
          onDrillQuiz={(quizId) => void send({ drillQuizId: quizId })}
          onLoadOlder={async () => {
            if (!current || !messages.length) return;
            try {
              const d = await api(
                "/threads/" +
                  current.id +
                  "?before=" +
                  encodeURIComponent(messages[0].id),
              );
              setMessages((existing) => [
                ...applyThinkingSeconds(d.messages),
                ...existing,
              ]);
              setOlder(Boolean(d.older));
            } catch (e) {
              setError((e as Error).message);
            }
          }}
          onEdit={(m) => {
            setStudyContext(m.studyContext);
            setText(m.text);
            setEditing(m.id);
            setFocusSignal((n) => n + 1);
          }}
          onRegenerate={(messageId) => void send({ regenerateId: messageId })}
          onQuizFrom={(messageId) => void send({ quizFromId: messageId })}
          onSwitchBranch={async (headId) => {
            if (!current) return;
            await api("/threads/" + current.id, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ headId }),
            });
            await open(current.id);
          }}
          onOpenCheckpoint={(cp) => setSummaryCheckpoint(cp)}
        />

        {loadingContext && (
          <div className="chat-study-context" role="status">
            Loading study session…
          </div>
        )}
        {studyContext && (
          <div className="chat-study-context">
            <details>
              <summary>{studyContext.label}</summary>
              <div>{studyContext.context}</div>
            </details>
            <button
              className="chat-icon-btn"
              type="button"
              aria-label="Remove study context"
              disabled={busy}
              onClick={() => setStudyContext(undefined)}
            >
              <X size={16} />
            </button>
          </div>
        )}
        <ChatComposer
          settings={
            <StudyOptions
              value={preferences}
              set={setPreferences}
              busy={busy}
              ocr={ocr}
              setOcr={setOcr}
              showOcr={files.some((f) => /\.pdf$/i.test(f.name))}
            />
          }
          sourceLabel={sources.find((s) => s.id === sourceIds[0])?.label}
          courseTitle={tutor?.title}
          text={text}
          onTextChange={setText}
          onSend={() => void send(editing ? { editId: editing } : {})}
          onStop={stop}
          busy={busy}
          status={status}
          error={failedId && messages.some((m) => m.id === failedId) ? "" : error}
          canSend={canSend}
          editing={Boolean(editing)}
          onCancelEdit={() => {
            setEditing(null);
            setStudyContext(undefined);
            setText("");
          }}
          models={models}
          model={model}
          effort={effort}
          onSelectModel={(nextModel, nextEffort) => {
            setModel(nextModel);
            setEffort(nextEffort);
          }}
          study={study}
          onToggleStudy={() => setStudy((s) => !s)}
          skills={skills}
          skillIds={skillIds}
          threadSkillIds={threadSkillIds}
          onRemoveSkill={(id) => {
            setSkillIds((prev) => prev.filter((x) => x !== id));
            setThreadSkillIds((prev) => prev.filter((x) => x !== id));
          }}
          onActivateSkill={(id) => {
            if (!skillIds.includes(id)) setSkillIds((prev) => [...prev, id]);
          }}
          sourceIds={sourceIds}
          evidenceOnly={evidenceOnly}
          onClearSources={() => {
            setSourceIds([]);
            setEvidenceOnly(false);
          }}
          files={files}
          onAddFiles={(incoming) => setFiles((prev) => [...prev, ...incoming])}
          onRemoveFile={(index) =>
            setFiles((prev) => prev.filter((_, j) => j !== index))
          }
          attachments={attachments}
          selectedAttachments={selectedAttachments}
          onToggleAttachment={(id) =>
            toggle(id, selectedAttachments, setSelectedAttachments)
          }
          onOpenSkills={() => setSkillsOpen(true)}
          onOpenSources={() => setSourcesOpen(true)}
          onOpenFiles={() => setFilesOpen(true)}
          contextPercent={contextPercent}
          hasCompacted={checkpoints.length > 0}
          focusSignal={focusSignal}
        />
        {!messages.length && !busy && (
          <div className="chat-prompts">
            {(
              [
                [
                  "teach",
                  Lightbulb,
                  studyContext ? "Explain this" : "Explain a concept",
                  studyContext
                    ? "Walk me through this question step by step."
                    : "Help me understand ",
                ],
                [
                  "cards",
                  Layers,
                  "Flashcards",
                  studyContext
                    ? "Make flashcards about the concepts tested here."
                    : "Make flashcards about ",
                ],
                [
                  "quiz",
                  ListChecks,
                  "Quiz me",
                  studyContext
                    ? "Quiz me on the same concept with new examples."
                    : tutor
                      ? "Quiz me on key concepts from " + tutor.title + "."
                      : "Quiz me on ",
                ],
              ] as const
            ).map(([mode, Icon, label, prompt]) => (
              <button
                type="button"
                key={mode}
                onClick={() => {
                  setPreferences(initialPreferences(mode));
                  setText((value) => (value.trim() ? value : prompt));
                  setFocusSignal((n) => n + 1);
                }}
              >
                <Icon size={16} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        )}
      </section>

      <RenameThreadDialog
        thread={renameTarget}
        onClose={() => setRenameTarget(null)}
        onSave={async (id, title) => {
          await api("/threads/" + id, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title }),
          });
          if (current?.id === id) await open(id);
          await refresh();
        }}
      />

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        title={
          confirmDelete?.kind === "thread"
            ? "Delete chat?"
            : confirmDelete?.kind === "skill"
              ? "Delete skill?"
              : "Delete file?"
        }
        message={
          confirmDelete?.kind === "thread"
            ? `Delete "${confirmDelete.thread.title || "New chat"}" and its messages?`
            : confirmDelete?.kind === "skill"
              ? `Delete skill "${confirmDelete.skill.name}"?`
              : confirmDelete?.kind === "file"
                ? `Remove "${confirmDelete.file.name}" from this chat?`
                : ""
        }
        onClose={() => setConfirmDelete(null)}
        onConfirm={async () => {
          if (!confirmDelete) return;
          if (confirmDelete.kind === "thread") {
            const id = confirmDelete.thread.id;
            await api("/threads/" + id, { method: "DELETE" });
            if (current?.id === id) {
              resetDraft();
              selectedThread.current = "";
              setCurrent(null);
              setMessages([]);
              setBranches([]);
              setCheckpoints([]);
              setAttachments([]);
              setSelectedAttachments([]);
            }
            await refresh();
          } else if (confirmDelete.kind === "skill") {
            const id = confirmDelete.skill.id;
            await api("/skills/" + id, { method: "DELETE" });
            setSkills((await api("/skills")).skills);
            setSkillIds((prev) => prev.filter((x) => x !== id));
            setThreadSkillIds((prev) => prev.filter((x) => x !== id));
          } else if (confirmDelete.kind === "file" && current) {
            const id = confirmDelete.file.id;
            await api("/threads/" + current.id + "/attachments/" + id, {
              method: "DELETE",
            });
            clearUpload(current.id, id);
            setAttachments((prev) => prev.filter((x) => x.id !== id));
            setSelectedAttachments((prev) => prev.filter((x) => x !== id));
          }
        }}
      />

      <SkillsDialog
        open={skillsOpen}
        onClose={() => setSkillsOpen(false)}
        skills={skills}
        skillIds={skillIds}
        threadSkillIds={threadSkillIds}
        onToggleSkill={(id) => toggle(id, skillIds, setSkillIds)}
        onToggleThreadSkill={(id) => toggle(id, threadSkillIds, setThreadSkillIds)}
        onSaveSkill={async (data, editId) => {
          if (editId) {
            await api("/skills/" + editId, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(data),
            });
          } else {
            await api("/skills", jsonReq(data));
          }
          setSkills((await api("/skills")).skills);
        }}
        onDeleteSkill={(skill) => setConfirmDelete({ kind: "skill", skill })}
      />

      <SourcesDialog
        courseTitle={tutor?.title}
        open={sourcesOpen}
        onClose={() => setSourcesOpen(false)}
        sources={sources}
        sourceIds={sourceIds}
        evidenceOnly={evidenceOnly}
        onToggleSource={(id) => toggle(id, sourceIds, setSourceIds)}
        onToggleEvidenceOnly={() => setEvidenceOnly((e) => !e)}
        onClear={() => {
          setSourceIds([]);
          setEvidenceOnly(false);
        }}
      />

      <FilesDialog
        open={filesOpen}
        onClose={() => setFilesOpen(false)}
        attachments={attachments}
        selectedAttachments={selectedAttachments}
        onToggleAttachment={(id) =>
          toggle(id, selectedAttachments, setSelectedAttachments)
        }
        onRetryExtraction={async (a) => {
          if (!current) return;
          try {
            setBusy(true);
            setStatus("Reading " + a.name + "…");
            const response = await fetch(
              apiBase + "/threads/" + current.id + "/attachments/" + a.id,
            );
            if (!response.ok) throw Error("Could not retrieve attachment");
            const blob = await response.blob();
            await uploadExtraction(
              current.id,
              a.id,
              new File([blob], a.name, { type: a.mimeType }),
              apiBase,
              { ocr, progress: setStatus },
            );
            await open(current.id);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
            setStatus("");
          }
        }}
        onDeleteAttachment={(file) => setConfirmDelete({ kind: "file", file })}
      />

      <SummaryDialog
        checkpoint={summaryCheckpoint}
        onClose={() => setSummaryCheckpoint(null)}
      />

      {owner && (
        <ModelStatusDialog
          open={modelStatusOpen}
          onClose={() => setModelStatusOpen(false)}
          models={models}
          embedding={embeddingInfo}
          probingKey={probingKey}
          onProbe={async (key) => {
            setProbingKey(key);
            setError("");
            try {
              await api("/models/probe", jsonReq({ key }));
              await loadModels(key === "embeddings" ? undefined : key);
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setProbingKey(null);
            }
          }}
        />
      )}
    </main>
  );
}
