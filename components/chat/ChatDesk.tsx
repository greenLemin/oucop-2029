"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */
import {useStudy} from "../finals/useStudy";
import {initialPreferences} from "@/lib/chat/study";
import {StudyOptions} from "./StudyOptions";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Menu, PanelLeftOpen, SquarePen, X } from "lucide-react";
import { accountSignInPath, safeCourseReturnPath } from "@/lib/account-links";
import { courseApi, courseLink, sourceLink } from "@/lib/finals/links";
import type { TutorState } from "@/lib/finals/types";
import { TutorArchive, archivePlainText, archiveTranscript } from "./TutorArchive";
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

function backLabelFor(returnHref: string | undefined): string | undefined {
  if (!returnHref) return undefined;
  try {
    const view = new URL(returnHref, "https://app.local").searchParams.get("view");
    if (view === "materials") return "Back to materials";
    if (view === "review") return "Back to review";
    if (view === "practice") return "Back to practice";
  } catch {
    return "Back to course";
  }
  return "Back to course";
}

export function ChatDesk({ owner, tutor, embedded = false }: { owner: boolean; tutor?: TutorCourse; embedded?: boolean }) {
  const apiBase = tutor ? courseApi(tutor.id) + "/tutor-chat" : "/api/chat";
  const courseHref = tutor ? courseLink(tutor.id) : undefined;
  const backHref = tutor ? safeCourseReturnPath(tutor.returnTo, courseHref!) : undefined;
  const backLabel = backLabelFor(backHref);
  const reviewHref = tutor?.attempt ? courseHref + "?attempt=" + encodeURIComponent(tutor.attempt) +
    (tutor.question ? "&question=" + encodeURIComponent(tutor.question) : "") : undefined;
  const [archivedChat, setArchivedChat] = useState<TutorState | null>(null);
  const [studyContext, setStudyContext] = useState<Message["studyContext"]>();
  const [loadingContext, setLoadingContext] = useState(Boolean(tutor?.question || tutor?.focus));
  const handoff = useRef(true);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [current, setCurrent] = useState<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [branches, setBranches] = useState<BranchRef[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [embeddingInfo, setEmbeddingInfo] = useState<EmbeddingInfo>();
  const [desktopHistoryCollapsed, setDesktopHistoryCollapsed] = useState(false);
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const isMobile = useIsMobile();
  const mobileHistoryButton = useRef<HTMLButtonElement>(null);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [study, setStudy] = useState(false);
  const desk=useStudy(tutor?.id??"");
  const [preferences,setPreferences]=useState(()=>initialPreferences(tutor?.mode));
  const [ocr,setOcr]=useState(false);
  const quiz=preferences.mode==="quiz";
  const setQuiz=(fn:(v:boolean)=>boolean)=>setPreferences(p=>({...p,mode:fn(p.mode==="quiz")?"quiz":"ask"}));
  const [sources, setSources] = useState<CourseSource[]>([]);
  const [sourceIds, setSourceIds] = useState<string[]>(()=>tutor?.documents?.map(d=>tutor.id+":"+d.id)??[]);
  const [evidenceOnly, setEvidenceOnly] = useState(Boolean(tutor?.documents?.length));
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
  const [summaryCheckpoint, setSummaryCheckpoint] =
    useState<Checkpoint | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const runRef = useRef<string | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const thinkingStartRef = useRef<number | null>(null);
  const thinkingSecondsMap = useRef<Map<string, number>>(new Map());

  const api = async (path: string, options?: RequestInit) => {
    if (tutor?.signedIn && (path.startsWith("/threads?") || path === "/skills"))
      await syncGuestTutor().catch((e) => setError((e as Error).message));
    const r = await fetch(apiBase + path, options);
    if (r.ok && tutor && !tutor.signedIn && options?.method === "POST" && (path === "/threads" || path === "/skills"))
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
    void loadTutorContext(tutor).then((context) => {
      if (!active || !handoff.current) return;
      if (context) {
        setStudyContext({ label: context.label.slice(0, 180), context: context.context });
        setText((draft) => draft || context.prompt);
      } else if (tutor.focus === "plan") {
        setText((draft) => draft || "Help me build a study plan for " + tutor.title + ".");
      }
    }).catch((cause) => {
      if (active && handoff.current) setError((cause as Error).message);
    }).finally(() => { if (active) setLoadingContext(false); });
    return () => { active = false; };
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
      setThreads(
        (await api("/threads?q=" + encodeURIComponent(search))).threads,
      );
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
      const d = await api("/threads/" + id);
      if (switching) resetDraft();
      setArchivedChat(null);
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
      try { setAnswers(JSON.parse(localStorage.getItem("p2.quiz."+id)??"{}")??{}); } catch {setAnswers({});}
      return d.messages as Message[];
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const loadModels = async (preferKey?: string) => {
    const d = await api("/models");
    const next = (d.models as Model[]).map(m=>m.label==="DeepSeek V4.1 Flash 1017"?{...m,label:"DeepSeek V4.1 Flash 1214"}:m);
    setModels(next);
    setEmbeddingInfo(d.embedding);
    const currentValid = next.find(
      (x) => x.key === (preferKey ?? model) && x.status === "verified",
    );
    const fallback = next.find((x) => x.status === "verified");
    const chosen = currentValid ?? fallback;
    if (chosen) {
      setModel(chosen.key);
      setEffort((prev) =>
        chosen.efforts.includes(prev) ? prev : chosen.defaultEffort,
      );
    }
  };

  const readInitial=useEffectEvent((path:string)=>api(path));
  const openSaved=useEffectEvent((id:string)=>open(id));
  useEffect(() => {
    let active = true;
    void readInitial("/threads?q=" + encodeURIComponent(search))
      .then((d) => {
        if (active) setThreads(d.threads);
      })
      .catch((e) => {
        if (active) setError((e as Error).message);
      });
    return () => {
      active = false;
    };
  }, [search]);

  useEffect(() => {
    let active = true;
    const thread=tutor?.thread;
    if(thread&&/^[a-zA-Z0-9_-]{1,100}$/.test(thread))queueMicrotask(()=>{if(active)void openSaved(thread)});
    void readInitial("/models")
      .then((d) => {
        if (!active) return;
        const next = (d.models as Model[]).map(m=>m.label==="DeepSeek V4.1 Flash 1017"?{...m,label:"DeepSeek V4.1 Flash 1214"}:m);
        setModels(next);
        setEmbeddingInfo(d.embedding);
        const chosen = next.find((x) => x.status === "verified");
        if (chosen) {
          setModel(chosen.key);
          // Start Tutor with a fast response. Students can still select any
          // verified reasoning level on the same model.
          setEffort(tutor && chosen.efforts.includes("off") ? "off" : chosen.defaultEffort);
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
    setArchivedChat(null);
    if (archived) setStudyContext({ label: "Earlier tutor chat", context: archived });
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
      busy || loadingContext ||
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
    const prompt = text;
    const direct = !extra.regenerateId && !extra.quizFromId && !extra.drillQuizId;
    try {
      if (!thread) {
        const d = await api("/threads", jsonReq({ title: studyContext?.label.slice(0, 120) }));
        thread = d.thread;
        setCurrent(thread);
      }
      if (!thread) return;
      setError("");
      setLiveReasoning("");
      setLiveSummary("");
      setLiveUsage(null);
      thinkingStartRef.current = null;
      if (files.length) setStatus("Uploading files…");
      const uploaded: string[] = [];
      for (const f of files) {
        const duration = await videoDuration(f);
        const attachmentId = await uploadFile(thread.id, f, duration, apiBase);
        uploaded.push(attachmentId);
        setStatus("Reading " + f.name + "…");
        await uploadExtraction(thread.id, attachmentId, f, apiBase,{ocr,progress:setStatus});
        void (async () => {
          try {
            for (let n = 0; n < 20; n++) {
              const result = await api(
                "/threads/" + thread!.id + "/index",
                jsonReq({ id: attachmentId }),
              );
              if (!result.more) break;
            }
          } catch {
            /* lexical retrieval remains available */
          }
        })();
      }
      setFiles([]);
      setStatus("Preparing response…");
      const controller = new AbortController();
      abortRef.current = controller;
      const r = await fetch(apiBase + "/threads/" + thread.id + "/runs", {
        ...jsonReq({
          id: crypto.randomUUID(),
          text: direct ? prompt || undefined : undefined,
          studyContext: direct ? studyContext : undefined,
          model,
          effort,
          study,
          quiz,preferences,
          skillIds,
          threadSkillIds,
          sourceIds,
          attachmentIds: [...selectedAttachments, ...uploaded],
          evidenceOnly,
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
      let activeAssistantId = "";
      let ended = false;
      while (true) {
        const packet = await reader.read().catch((error) => {
          if (controller.signal.aborted || !activeAssistantId) throw error;
          return { value: undefined, done: true };
        });
        if (packet.done) break;
        buffer = (buffer + decoder.decode(packet.value, { stream: true })).replace(/\r\n/g, "\n");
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
            if (direct) {
              setText("");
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
            setMessages((m) =>
              m.map((x, j) =>
                j === m.length - 1 ? { ...x, text: x.text + d.text } : x,
              ),
            );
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
            if (d.summary) setLiveSummary((x) => x + d.text);
            else setLiveReasoning((x) => x + d.text);
          }
          if (event === "usage") setLiveUsage(d);
          if (event === "error" || event === "done") ended = true;
          if (event === "error") setError(d.error);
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
      const saved = await open(thread.id);
      if (!ended && saved && !saved.some((message) =>
        message.id === activeAssistantId && message.status === "complete"
      )) setError("The stream ended early. Regenerate to try again.");
      await refresh();
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setBusy(false);
      setStatus("");
      abortRef.current = null;
      runRef.current = null;
    }
  };

  const stop = () => {
    if (current && runRef.current)
      void fetch(apiBase + "/threads/" + current.id + "/runs/" + runRef.current, {
        method: "DELETE",
      });
    abortRef.current?.abort();
    if (current) void open(current.id);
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

  const canSend = !loadingContext &&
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
        (embedded ? " is-embedded" : "") +
        (desktopHistoryCollapsed ? " is-sidebar-collapsed" : "") +
        (mobileOpen ? " is-mobile-sidebar-open" : "")
      }
      id="main-content"
    >
      <ChatSidebar
        busy={busy}
        backHref={backHref}
        backLabel={backLabel}
        open={!desktopHistoryCollapsed || mobileOpen}
        mobileOpen={mobileOpen}
        onClose={() => {
          if (mobileOpen) {
            setMobileHistoryOpen(false);
            requestAnimationFrame(() => mobileHistoryButton.current?.focus());
          } else setDesktopHistoryCollapsed(true);
        }}
        threads={threads}
        currentId={archivedChat ? undefined : current?.id}
        search={search}
        onSearchChange={setSearch}
        onNewChat={() => void create()}
        onOpenThread={(id) => void open(id, true)}
        onPin={async t=>{
          try{await api("/threads/"+t.id,{...jsonReq({pinned:!t.pinned}),method:"PATCH"});await refresh()}
          catch(e){setError((e as Error).message)}
        }}
        onRequestRename={(t) => setRenameTarget(t)}
        onRequestDelete={(t) => setConfirmDelete({ kind: "thread", thread: t })}
        owner={owner}
        models={models}
        onOpenModelStatus={() => setModelStatusOpen(true)}
        archive={
          tutor ? (
            <TutorArchive
              course={tutor.id}
              signedIn={tutor.signedIn}
              selectedId={archivedChat?.id}
              disabled={busy}
              onSelect={(chat) => {
                setArchivedChat(chat);
                if (window.matchMedia("(max-width: 767px)").matches) {
                  setMobileHistoryOpen(false);
                }
              }}
              onDeleted={(id) => {
                setArchivedChat((prev) => (prev?.id === id ? null : prev));
              }}
            />
          ) : undefined
        }
      >
        {tutor && (reviewHref || !tutor.signedIn) && <>
          {reviewHref && <a className="chat-status-btn" href={reviewHref}>Return to practice session</a>}
          {!tutor.signedIn && <a className="chat-status-btn" href={accountSignInPath(backHref ?? courseHref!)} target="_top">Sign in to sync chats</a>}
        </>}
      </ChatSidebar>

      <section className="chat-main" inert={mobileOpen}>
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
            {tutor && <a href={courseHref} className="chat-course-link" title={tutor.title}>{tutor.title}</a>}
            {archivedChat ? (
              <h1 className="chat-topbar-title">{archivedChat.title || "Earlier tutor chat"}</h1>
            ) : current ? (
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
            {!embedded && <AppearanceControl />}
            {(isMobile || desktopHistoryCollapsed || current || archivedChat) && (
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

        {archivedChat && tutor ? (
          <div className="chat-scroll-region">
            <div className="chat-column chat-archive-view">
              <div className="chat-archive-banner" role="status">
                <div>
                  <strong>Earlier tutor chat</strong>
                  <p>Read-only transcript. Continue in a new chat to ask follow-up questions.</p>
                </div>
                <div className="chat-archive-banner-actions">
                  <button
                    type="button"
                    className="chat-btn-secondary"
                    onClick={() => setArchivedChat(null)}
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    className="chat-btn-primary"
                    onClick={() => create(archiveTranscript(archivedChat))}
                  >
                    Continue in a new chat
                  </button>
                </div>
              </div>
              {archivedChat.messages.map((message) => (
                <article className="chat-archive-turn" key={message.id}>
                  <strong>{message.role === "student" ? "You" : "Tutor"}</strong>
                  <p>{archivePlainText(message)}</p>
                  {message.citations?.map(({ source, id, text: citationText }) => (
                    <details className="chat-archive-citation" key={id}>
                      <summary>{source.label}</summary>
                      <p>{citationText}</p>
                      <a className="text-link" href={sourceLink(tutor.id, source)} target="_blank" rel="noreferrer">Open source</a>
                    </details>
                  ))}
                </article>
              ))}
            </div>
          </div>
        ) : (
          <>
            <ChatMessageList
              library={tutor&&current?{...desk,href:courseHref+"?view=tutor&thread="+encodeURIComponent(current.id),review:courseHref+"?view=review"}:undefined}
              onFollow={prompt=>{setPreferences(initialPreferences());setText(prompt);}}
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
                setAnswers(prev=>{
                  const next={...prev,[questionId]:choice};
                  try {if(current)localStorage.setItem("p2.quiz."+current.id,JSON.stringify(next))}catch{}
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
              onStarterClick={(prompt) => {
                setText(prompt);
                setFocusSignal((n) => n + 1);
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

            {loadingContext && <div className="chat-study-context" role="status">Loading study session…</div>}
            {studyContext && (
              <div className="chat-study-context">
                <details>
                  <summary>{studyContext.label}</summary>
                  <div>{studyContext.context}</div>
                </details>
                <button className="chat-icon-btn" type="button" aria-label="Remove study context" disabled={busy}
                  onClick={() => setStudyContext(undefined)}><X size={16} /></button>
              </div>
            )}
            <StudyOptions value={preferences} set={setPreferences} busy={busy} ocr={ocr} setOcr={setOcr}/>
            <ChatComposer
              courseTitle={tutor?.title}
              text={text}
              onTextChange={setText}
              onSend={() => void send(editing ? { editId: editing } : {})}
              onStop={stop}
              busy={busy}
              status={status}
              error={error}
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
              quiz={quiz}
              onToggleQuiz={() => setQuiz((q) => !q)}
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
          </>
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
        onToggleThreadSkill={(id) =>
          toggle(id, threadSkillIds, setThreadSkillIds)
        }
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
              apiBase,{ocr,progress:setStatus},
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
