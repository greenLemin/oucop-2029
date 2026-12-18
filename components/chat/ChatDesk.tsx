"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */
import {useStudy} from "../finals/useStudy";
import {initialPreferences} from "@/lib/chat/study";
import {StudyOptions} from "./StudyOptions";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { StudyItem } from "@/lib/finals/study-items";
import { Menu, PanelLeftOpen, SquarePen, X } from "lucide-react";
import { accountSignInPath } from "@/lib/account-links";
import { readChatJson, type ChatRequestError } from "@/lib/chat/errors";
import { courseApi, courseLink } from "@/lib/finals/links";
import { GENERAL_STUDY_COURSE, STUDY_COURSE_TITLES } from "@/lib/finals/study-items";
import { TutorArchive } from "./TutorArchive";
import { loadTutorContext, type TutorCourse } from "./tutorContext";
import { noteGuestTutorActivity, syncGuestTutor } from "./tutorSync";
import { useIsMobile } from "@/hooks/use-mobile";
import { handoffFocus } from "@/hooks/focus-handoff";
import { AppearanceControl } from "@/components/finals/Appearance";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { PdfCitationViewer } from "./PdfCitationViewer";
import type { CitationItem } from "./citations";
import { runWithConcurrency, uploadExtraction, videoDuration } from "./extract";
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

const jsonReq = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const DEFAULT_STUDY_COURSES = [
  GENERAL_STUDY_COURSE,
  "pharmacy-practice-iii",
  "pharmacokinetics",
  "pharmaceutical-biotechnology",
  "pharmaceutical-care-i-health-module",
  "principles-of-drug-action-ii",
].map((id) => ({ id, title: STUDY_COURSE_TITLES[id] ?? id }));

export function ChatDesk({
  owner,
  tutor,
  initialThread,
  studyCourses,
}: {
  owner: boolean;
  tutor?: TutorCourse;
  initialThread?: string;
  studyCourses?: { id: string; title: string }[];
}) {
  const apiBase = tutor ? courseApi(tutor.id) + "/tutor-chat" : "/api/chat";
  const isGuest = Boolean(tutor && !tutor.signedIn);
  const courseHref = tutor ? courseLink(tutor.id) : undefined;
  const signInHref = tutor ? accountSignInPath(courseHref + "?view=tutor") : undefined;
  const reviewHref = tutor?.attempt ? courseHref + "?attempt=" + encodeURIComponent(tutor.attempt) +
    (tutor.question ? "&question=" + encodeURIComponent(tutor.question) : "") : undefined;
  const [studyContext, setStudyContext] = useState<Message["studyContext"]>();
  const [loadingContext, setLoadingContext] = useState(Boolean(tutor?.question || tutor?.focus));
  const handoff = useRef(true);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [loadingThreads, setLoadingThreads] = useState(true);
  const [current, setCurrent] = useState<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [branches, setBranches] = useState<BranchRef[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [loadingModels, setLoadingModels] = useState(true);
  const [embeddingInfo, setEmbeddingInfo] = useState<EmbeddingInfo>();
  const [desktopHistoryCollapsed, setDesktopHistoryCollapsed] = useState(false);
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const isMobile = useIsMobile();
  const [narrowSplit, setNarrowSplit] = useState(false);
  const [activeCitation, setActiveCitation] = useState<CitationItem | null>(null);
  useEffect(() => {
    const mql = window.matchMedia("(max-width: 899px)");
    const update = () => setNarrowSplit(mql.matches);
    update();
    mql.addEventListener("change", update);
    return () => mql.removeEventListener("change", update);
  }, []);
  const mobileHistoryButton = useRef<HTMLButtonElement>(null);
  const desktopShowSidebarButton = useRef<HTMLButtonElement>(null);
  const desktopHideSidebarButton = useRef<HTMLButtonElement>(null);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [retryRequest, setRetryRequest] = useState<
    | { kind: "refresh" }
    | { kind: "models" }
    | { kind: "open"; id: string; switching: boolean }
    | { kind: "pin"; thread: Thread }
    | { kind: "older" }
    | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [saveCourse, setSaveCourse] = useState<string>(tutor?.id ?? GENERAL_STUDY_COURSE);
  const desk=useStudy(tutor?.id ?? saveCourse);
  const [preferences,setPreferences]=useState(()=>initialPreferences(tutor?.mode));
  const [ocr,setOcr]=useState(false);
  const study = preferences.mode === "teach" || preferences.mode === "hint";
  const quiz = preferences.mode === "quiz";
  const toggleStudyMode = () =>
    setPreferences((p) => ({
      ...p,
      mode:
        p.mode === "teach" || p.mode === "hint"
          ? "ask"
          : p.mode === "quiz"
            ? "teach"
            : "teach",
    }));
  const toggleQuizMode = () =>
    setPreferences((p) => ({
      ...p,
      mode: p.mode === "quiz" ? "ask" : "quiz",
    }));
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
  const activeThreadIdRef = useRef<string | null>(null);
  const activeAssistantIdRef = useRef<string>("");
  const pendingDeltaRef = useRef("");
  const deltaFrameRef = useRef<number | null>(null);
  const streamSourcesRef = useRef<NonNullable<Message["citations"]>>([]);
  const stoppedRef = useRef(false);
  const [focusSignal, setFocusSignal] = useState(0);
  const thinkingStartRef = useRef<number | null>(null);
  const thinkingSecondsMap = useRef<Map<string, number>>(new Map());
  const uploadedFilesRef = useRef<WeakMap<File, { threadId: string; attachmentId: string; extracted: boolean }>>(new WeakMap());
  const [retryPayload, setRetryPayload] = useState<Record<string, unknown> | null>(null);
  const [retryUntil, setRetryUntil] = useState(0);
  const [retryRemaining, setRetryRemaining] = useState(0);

  const applyRetryCooldown = (seconds?: number) => {
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
      const whole = Math.ceil(seconds);
      setRetryUntil(Date.now() + whole * 1000);
      setRetryRemaining(whole);
    } else {
      setRetryUntil(0);
      setRetryRemaining(0);
    }
  };

  useEffect(() => {
    if (!retryUntil) return;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((retryUntil - Date.now()) / 1000));
      setRetryRemaining(remaining);
      if (remaining === 0) setRetryUntil(0);
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [retryUntil]);

  const matchStreamCitations = (
    content: string,
    availableSources: NonNullable<Message["citations"]>,
  ): NonNullable<Message["citations"]> | undefined => {
    if (!availableSources.length || !content) return undefined;
    const found = new Set<string>();
    for (const match of content.matchAll(/\[((?:S\d+)(?:,\s*S\d+)*)\]/gi)) {
      for (const part of match[1].split(",")) {
        found.add(part.trim().toUpperCase());
      }
    }
    if (!found.size) return undefined;
    const matched = availableSources.filter((s) =>
      found.has(s.id.toUpperCase()),
    );
    return matched.length ? matched : undefined;
  };

  const flushPendingDelta = useCallback(() => {
    if (deltaFrameRef.current !== null) {
      cancelAnimationFrame(deltaFrameRef.current);
      deltaFrameRef.current = null;
    }
    const chunk = pendingDeltaRef.current;
    if (!chunk) return;
    pendingDeltaRef.current = "";
    const targetId = activeAssistantIdRef.current;
    const availableSources = streamSourcesRef.current;
    setMessages((prev) =>
      prev.map((x, j) => {
        const isTarget = targetId ? x.id === targetId : j === prev.length - 1;
        if (!isTarget) return x;
        const nextText = x.text + chunk;
        const matched = matchStreamCitations(nextText, availableSources);
        let nextCitations = x.citations;
        if (matched) {
          const sameIds =
            x.citations &&
            x.citations.length === matched.length &&
            x.citations.every((c, idx) => c.id === matched[idx].id);
          if (!sameIds) nextCitations = matched;
        }
        return nextCitations === x.citations
          ? { ...x, text: nextText }
          : { ...x, text: nextText, citations: nextCitations };
      }),
    );
  }, []);

  const queueDelta = useCallback(
    (chunk: string) => {
      pendingDeltaRef.current += chunk;
      if (deltaFrameRef.current === null) {
        deltaFrameRef.current = requestAnimationFrame(flushPendingDelta);
      }
    },
    [flushPendingDelta],
  );

  useEffect(() => {
    return () => {
      if (deltaFrameRef.current !== null) {
        cancelAnimationFrame(deltaFrameRef.current);
        deltaFrameRef.current = null;
      }
    };
  }, []);

  const api = async (path: string, options?: RequestInit) => {
    if (tutor?.signedIn && (path.startsWith("/threads?") || path === "/skills"))
      await syncGuestTutor().catch((e) => setError((e as Error).message));
    const r = await fetch(apiBase + path, options);
    if (r.ok && tutor && !tutor.signedIn && options?.method === "POST" && (path === "/threads" || path === "/skills"))
      noteGuestTutorActivity();
    return readChatJson<any>(r, "Request failed");
  };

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

  const showError = (
    message: string,
    retry?:
      | { kind: "refresh" }
      | { kind: "models" }
      | { kind: "open"; id: string; switching: boolean }
      | { kind: "pin"; thread: Thread }
      | { kind: "older" },
  ) => {
    setError(message);
    setRetryRequest(retry ?? null);
  };

  const clearError = () => {
    setError("");
    setRetryRequest(null);
  };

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
    clearError();
    setRetryPayload(null);
    applyRetryCooldown(0);
    setLiveUsage(null);
  }

  const refresh = async () => {
    setLoadingThreads(true);
    try {
      setThreads(
        (await api("/threads?q=" + encodeURIComponent(search))).threads,
      );
      clearError();
    } catch (e) {
      showError((e as Error).message, { kind: "refresh" });
    } finally {
      setLoadingThreads(false);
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
      showError((e as Error).message, { kind: "open", id, switching });
    }
  };

  const loadModels = async (preferKey?: string) => {
    setLoadingModels(true);
    try {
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
    clearError();
    } catch (e) {
      showError((e as Error).message, { kind: "models" });
    } finally {
      setLoadingModels(false);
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
        if (active) showError((e as Error).message, { kind: "refresh" });
      })
      .finally(() => {
        if (active) setLoadingThreads(false);
      });
    return () => {
      active = false;
    };
  }, [search]);

  useEffect(() => {
    let active = true;
    const thread=tutor?.thread??initialThread;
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
  }, [tutor, initialThread]);

  const create = (archived?: string) => {
    if (busy) return;
    resetDraft();
    if (archived) setStudyContext({ label: "Earlier tutor chat", context: archived });
    setCurrent(null);
    setThreadSkillIds([]);
    setMessages([]);
    setBranches([]);
    setCheckpoints([]);
    setAttachments([]);
    setSelectedAttachments([]);
    setOlder(false);
    clearError();
    setRetryPayload(null);
    applyRetryCooldown(0);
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
    const prevEditing = editing;
    const prevStudyContext = studyContext;
    const direct = !extra.regenerateId && !extra.quizFromId && !extra.drillQuizId;
    const optimisticUserId = direct ? "optimistic-user-" + crypto.randomUUID() : "";
    const optimisticAssistantId = "optimistic-assistant-" + crypto.randomUUID();
    let started = false;
    let streamError = false;
    let activeAssistantId = optimisticAssistantId;
    pendingDeltaRef.current = "";
    streamSourcesRef.current = [];
    stoppedRef.current = false;
    activeAssistantIdRef.current = optimisticAssistantId;
    activeThreadIdRef.current = thread?.id ?? null;

    setError("");
    setLiveReasoning("");
    setLiveSummary("");
    setLiveUsage(null);
    thinkingStartRef.current = null;
    setStatus(!isGuest && files.length ? "Uploading files…" : "Preparing response…");
    if (direct) {
      setText("");
      setEditing(null);
      setStudyContext(undefined);
      setMessages((m) => [
        ...m,
        { id: optimisticUserId, role: "user", text: prompt, studyContext: prevStudyContext },
        { id: optimisticAssistantId, role: "assistant", text: "" },
      ]);
    } else {
      setMessages((m) => [
        ...m,
        { id: optimisticAssistantId, role: "assistant", text: "" },
      ]);
    }

    try {
      setError("");
      setRetryPayload(null);
      applyRetryCooldown(0);
      if (!thread) {
        const d = await api("/threads", jsonReq({ title: prevStudyContext?.label.slice(0, 120) }));
        thread = d.thread;
        setCurrent(thread);
      }
      if (!thread) return;
      activeThreadIdRef.current = thread.id;
      const activeThread = thread;
      const pendingFiles = isGuest ? [] : files;
      const uploaded: string[] = new Array(pendingFiles.length);
      if (pendingFiles.length) setStatus("Uploading files…");
      await runWithConcurrency(pendingFiles, 2, async (f, index) => {
        const cached = uploadedFilesRef.current.get(f);
        let attachmentId = cached?.threadId === activeThread.id ? cached.attachmentId : "";
        if (!attachmentId) {
          const duration = await videoDuration(f);
          attachmentId = await uploadFile(activeThread.id, f, duration, apiBase);
          uploadedFilesRef.current.set(f, { threadId: activeThread.id, attachmentId, extracted: false });
        }
        uploaded[index] = attachmentId;
        if (!cached || cached.threadId !== activeThread.id || !cached.extracted) {
          setStatus("Reading " + f.name + "…");
          await uploadExtraction(activeThread.id, attachmentId, f, apiBase, {
            ocr,
            progress: setStatus,
          });
          uploadedFilesRef.current.set(f, { threadId: activeThread.id, attachmentId, extracted: true });
          void (async () => {
            try {
              for (let n = 0; n < 20; n++) {
                const result = await api(
                  "/threads/" + activeThread.id + "/index",
                  jsonReq({ id: attachmentId }),
                );
                if (!result.more) break;
              }
            } catch {
              /* lexical retrieval remains available */
            }
          })();
        }
      });
      setFiles([]);
      setStatus("Preparing response…");
      const controller = new AbortController();
      abortRef.current = controller;
      const r = await fetch(apiBase + "/threads/" + thread.id + "/runs", {
        ...jsonReq({
          id: crypto.randomUUID(),
          text: direct ? prompt || undefined : undefined,
          studyContext: direct ? prevStudyContext : undefined,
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
        await readChatJson(r, "Could not start response");
      }
      if (!r.body) throw Error("Streaming unavailable");
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let ended = false;
      while (true) {
        const packet = await reader.read().catch((error) => {
          if (controller.signal.aborted || !started) throw error;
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
            started = true;
            runRef.current = d.runId;
            activeAssistantId = d.assistantId;
            activeAssistantIdRef.current = d.assistantId;
            setMessages((m) =>
              m.map((x) => {
                if (direct && x.id === optimisticUserId)
                  return { ...x, id: d.userId };
                if (x.id === optimisticAssistantId)
                  return { ...x, id: d.assistantId };
                return x;
              }),
            );
          }
          if (event === "sources") {
            streamSourcesRef.current = Array.isArray(d.sources) ? d.sources : [];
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
            queueDelta(d.text);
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
          if (event === "citations") {
            flushPendingDelta();
            const nextCitations = Array.isArray(d.citations) ? d.citations : [];
            setMessages((m) =>
              m.map((x) =>
                x.id === activeAssistantId
                  ? { ...x, citations: nextCitations }
                  : x,
              ),
            );
          }
          if (event === "usage") setLiveUsage(d);
          if (event === "error") {
            flushPendingDelta();
            ended = true;
            streamError = true;
            setError(d.error);
            applyRetryCooldown(d.retryAfterSeconds);
            setRetryPayload(activeAssistantId ? { regenerateId: activeAssistantId } : extra);
          }
          if (event === "done") {
            flushPendingDelta();
            ended = true;
            const secs = thinkingSecondsMap.current.get(d.message.id);
            setMessages((m) =>
              m.map((x) =>
                x.id === activeAssistantId || x.id === d.message.id
                  ? { ...d.message, ...(secs ? { thinkingSeconds: secs } : {}) }
                  : x,
              ),
            );
            setLiveReasoning("");
            setLiveSummary("");
            if (!streamError) setRetryPayload(null);
          }
        }
      }
      flushPendingDelta();
      // The host can close a stream after the final save but before delivering
      // the done event. Reconcile this exact reply before suggesting a retry.
      if (!ended && !stoppedRef.current) {
        const saved = await open(thread.id);
        if (
          saved &&
          !saved.some(
            (message) =>
              message.id === activeAssistantId && message.status === "complete",
          )
        ) {
          setError("The stream ended early. Regenerate to try again.");
          setRetryPayload(activeAssistantId ? { regenerateId: activeAssistantId } : extra);
        }
      } else if (!streamError) {
        setRetryPayload(null);
      }
      await refresh();
    } catch (e) {
      flushPendingDelta();
      if (!started) {
        setMessages((m) =>
          m.filter(
            (x) => x.id !== optimisticUserId && x.id !== optimisticAssistantId,
          ),
        );
        if (direct) {
          setText(prompt);
          setEditing(prevEditing);
          setStudyContext(prevStudyContext);
        }
      }
      if ((e as Error).name !== "AbortError") {
        setError((e as Error).message);
        applyRetryCooldown((e as ChatRequestError).retryAfterSeconds);
        setRetryPayload(activeAssistantId ? { regenerateId: activeAssistantId } : extra);
      }
    } finally {
      if (deltaFrameRef.current !== null) {
        cancelAnimationFrame(deltaFrameRef.current);
        deltaFrameRef.current = null;
      }
      pendingDeltaRef.current = "";
      streamSourcesRef.current = [];
      setBusy(false);
      setStatus("");
      abortRef.current = null;
      runRef.current = null;
      activeAssistantIdRef.current = "";
      activeThreadIdRef.current = null;
    }
  };

  const stop = async () => {
    stoppedRef.current = true;
    flushPendingDelta();
    const threadId = activeThreadIdRef.current ?? current?.id;
    const runId = runRef.current;
    const assistantId = activeAssistantIdRef.current;
    abortRef.current?.abort();
    if (threadId && runId) {
      try {
        await fetch(apiBase + "/threads/" + threadId + "/runs/" + runId, {
          method: "DELETE",
        });
      } catch {
        /* ignore network errors during cancellation */
      }
    }
    if (assistantId) {
      setMessages((m) =>
        m.map((x) =>
          x.id === assistantId && x.status !== "complete"
            ? { ...x, status: "cancelled" }
            : x,
        ),
      );
    }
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

  const latestRef = useRef({
    current,
    answers,
    messages,
    api,
    open,
    send,
    applyThinkingSeconds,
    deskSave: desk.save,
    deskRemove: desk.remove,
  });
  useEffect(() => {
    latestRef.current = {
      current,
      answers,
      messages,
      api,
      open,
      send,
      applyThinkingSeconds,
      deskSave: desk.save,
      deskRemove: desk.remove,
    };
  });

  const saveStudyItem = useCallback((item: StudyItem) => {
    latestRef.current.deskSave(item);
  }, []);
  const removeStudyItem = useCallback((id: string) => {
    latestRef.current.deskRemove(id);
  }, []);
  const currentId = current?.id;
  const library = useMemo(() => {
    if (!currentId) return undefined;
    const base = {
      items: desk.items,
      status: desk.status,
      save: saveStudyItem,
      remove: removeStudyItem,
    };
    if (tutor && courseHref) {
      return {
        ...base,
        href: courseHref + "?view=tutor&thread=" + encodeURIComponent(currentId),
        review: courseHref + "?view=review",
      };
    }
    return {
      ...base,
      href: "/chat?thread=" + encodeURIComponent(currentId),
      review: "/notebooks",
      course: saveCourse,
      onCourseChange: setSaveCourse,
      courses: studyCourses ?? DEFAULT_STUDY_COURSES,
    };
  }, [tutor, currentId, courseHref, desk.items, desk.status, saveStudyItem, removeStudyItem, saveCourse, studyCourses]);

  const handleFollow = useCallback((prompt: string) => {
    setPreferences(initialPreferences());
    setText(prompt);
  }, []);

  const handleAnswerChange = useCallback((questionId: string, choice: number) => {
    setAnswers((prev) => {
      const next = { ...prev, [questionId]: choice };
      try {
        const threadId = latestRef.current.current?.id;
        if (threadId) localStorage.setItem("p2.quiz." + threadId, JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const handleGradeQuiz = useCallback(async (quizId: string, questionIds: string[]) => {
    const { current: cur, answers: ans, api: callApi, open: openThread } = latestRef.current;
    if (!cur) return;
    await callApi(
      "/threads/" + cur.id + "/quizzes/" + quizId + "/attempts",
      jsonReq({
        answers: Object.fromEntries(
          questionIds
            .filter((id) => ans[id] !== undefined)
            .map((id) => [id, ans[id]]),
        ),
      }),
    );
    await openThread(cur.id);
  }, []);

  const handleDrillQuiz = useCallback((quizId: string) => {
    void latestRef.current.send({ drillQuizId: quizId });
  }, []);

  const handleLoadOlder = useCallback(async () => {
    const {
      current: cur,
      messages: msgs,
      api: callApi,
      applyThinkingSeconds: withThinking,
    } = latestRef.current;
    if (!cur || !msgs.length) return;
    try {
      const d = await callApi(
        "/threads/" + cur.id + "?before=" + encodeURIComponent(msgs[0].id),
      );
      setMessages((existing) => [...withThinking(d.messages), ...existing]);
      setOlder(Boolean(d.older));
    } catch (e) {
      showError((e as Error).message, { kind: "older" });
    }
  }, []);

  const handleStarterClick = useCallback((prompt: string) => {
    setText(prompt);
    setFocusSignal((n) => n + 1);
  }, []);

  const handleEdit = useCallback((m: Message) => {
    setStudyContext(m.studyContext);
    setText(m.text);
    setEditing(m.id);
    setFocusSignal((n) => n + 1);
  }, []);

  const handleRegenerate = useCallback((messageId: string) => {
    void latestRef.current.send({ regenerateId: messageId });
  }, []);

  const handleQuizFrom = useCallback((messageId: string) => {
    void latestRef.current.send({ quizFromId: messageId });
  }, []);

  const handleSwitchBranch = useCallback(async (headId: string) => {
    const { current: cur, api: callApi, open: openThread } = latestRef.current;
    if (!cur) return;
    await callApi("/threads/" + cur.id, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ headId }),
    });
    await openThread(cur.id);
  }, []);

  const handleOpenCheckpoint = useCallback((cp: Checkpoint) => {
    setSummaryCheckpoint(cp);
  }, []);

  const hasVerifiedModel = models.some((m) => m.status === "verified");
  const mobileOpen = isMobile && mobileHistoryOpen;
  const useSheetViewer = isMobile || narrowSplit;
  const showDockedViewer = Boolean(activeCitation) && !useSheetViewer;
  const selectedSources = sourceIds.map((id) => {
    const found = sources.find((s) => s.id === id);
    const tutorDocIndex =
      tutor?.documents?.findIndex((d) => `${tutor.id}:${d.id}` === id) ?? -1;
    const tutorDoc =
      tutorDocIndex >= 0 ? tutor?.documents?.[tutorDocIndex] : undefined;
    const raw = id.includes(":") ? id.slice(id.indexOf(":") + 1) : id;
    const fallback =
      raw.length > 28 ? raw.slice(0, 27) + "…" : raw || "Source";
    const base = found?.label || tutorDoc?.title || fallback;
    const label =
      tutor?.page && tutorDocIndex === 0 ? `${base} · p. ${tutor.page}` : base;
    return { id, label };
  });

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
        loadingThreads={loadingThreads}
        backHref={courseHref}
        isMobile={isMobile}
        desktopCloseRef={desktopHideSidebarButton}
        open={!desktopHistoryCollapsed || mobileOpen}
        mobileOpen={mobileOpen}
        onClose={() => {
          if (mobileOpen) {
            setMobileHistoryOpen(false);
            handoffFocus(mobileHistoryButton);
          } else {
            setDesktopHistoryCollapsed(true);
            handoffFocus(desktopShowSidebarButton);
          }
        }}
        threads={threads}
        currentId={current?.id}
        search={search}
        onSearchChange={setSearch}
        onNewChat={() => void create()}
        onOpenThread={(id) => void open(id, true)}
        onPin={async t=>{
          try{await api("/threads/"+t.id,{...jsonReq({pinned:!t.pinned}),method:"PATCH"});await refresh()}
          catch(e){showError((e as Error).message, { kind: "pin", thread: t })}
        }}
        onRequestRename={(t) => setRenameTarget(t)}
        onRequestDelete={(t) => setConfirmDelete({ kind: "thread", thread: t })}
        owner={owner}
        models={models}
        onOpenModelStatus={() => setModelStatusOpen(true)}
      >
        {tutor && <>
          {reviewHref && <a className="chat-status-btn" href={reviewHref}>Return to practice session</a>}
          <TutorArchive course={tutor.id} signedIn={tutor.signedIn} onContinue={create} />
          {!tutor.signedIn && signInHref && <a className="chat-status-btn" href={signInHref} target="_top">Sign in to sync chats</a>}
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
                ref={desktopShowSidebarButton}
                type="button"
                className="chat-icon-btn chat-open-sidebar-desktop"
                aria-label="Show sidebar"
                title="Show sidebar"
                aria-expanded={!desktopHistoryCollapsed}
                aria-controls="chat-history"
                onClick={() => {
                  setDesktopHistoryCollapsed(false);
                  handoffFocus(desktopHideSidebarButton);
                }}
              >
                <PanelLeftOpen size={18} aria-hidden="true" />
              </button>
            )}
            {tutor && <a href={courseHref} className="chat-course-link" title={tutor.title}>{tutor.title}</a>}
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
            {(isMobile || desktopHistoryCollapsed || current) && (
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

        <ResizablePanelGroup
          orientation="horizontal"
          className="chat-workspace-split"
        >
          <ResizablePanel
            id="chat-pane"
            defaultSize={showDockedViewer ? "52%" : "100%"}
            minSize="34%"
            className="chat-pane-panel"
          >
            <div className="chat-pane-inner">
              {!loadingModels && models.length > 0 && !hasVerifiedModel && (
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
          library={library}
          onFollow={handleFollow}
          tutor={tutor}
          contextLabel={studyContext?.label}
          messages={messages}
          branches={branches}
          checkpoints={checkpoints}
          older={older}
          busy={busy}
          status={status}
          liveReasoning={liveReasoning}
          liveSummary={liveSummary}
          answers={answers}
          onAnswerChange={handleAnswerChange}
          onGradeQuiz={handleGradeQuiz}
          onDrillQuiz={handleDrillQuiz}
          onLoadOlder={handleLoadOlder}
          onStarterClick={handleStarterClick}
          onEdit={handleEdit}
          onRegenerate={handleRegenerate}
          onQuizFrom={handleQuizFrom}
          onSwitchBranch={handleSwitchBranch}
          onOpenCheckpoint={handleOpenCheckpoint}
          activeCitationHref={activeCitation?.href}
          onOpenCitation={(citation) => setActiveCitation(citation)}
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
        <StudyOptions value={preferences} set={setPreferences} busy={busy} ocr={ocr} setOcr={setOcr} allowOcr={!isGuest}/>
        <ChatComposer
          courseTitle={tutor?.title}
          uploadsAllowed={!isGuest}
          signInHref={signInHref}
          text={text}
          onTextChange={setText}
          onSend={() => void send(editing ? { editId: editing } : {})}
          onStop={() => void stop()}
          busy={busy}
          status={status}
          error={error}
          onDismissError={clearError}
          onRetry={retryPayload ? () => void send(retryPayload) : undefined}
          retryAfterSeconds={retryRemaining}
          onRetryError={retryRequest ? () => {
            const pending = retryRequest;
            clearError();
            if (pending.kind === "refresh") void refresh();
            else if (pending.kind === "models") void loadModels();
            else if (pending.kind === "open") void open(pending.id, pending.switching);
            else if (pending.kind === "pin") {
              void api("/threads/" + pending.thread.id, { ...jsonReq({ pinned: !pending.thread.pinned }), method: "PATCH" })
                .then(() => refresh())
                .catch((e) => showError((e as Error).message, pending));
            } else if (pending.kind === "older" && current && messages.length) {
              void api("/threads/" + current.id + "?before=" + encodeURIComponent(messages[0].id))
                .then((d) => {
                  setMessages((existing) => [...applyThinkingSeconds(d.messages), ...existing]);
                  setOlder(Boolean(d.older));
                })
                .catch((e) => showError((e as Error).message, pending));
            }
          } : undefined}
          canSend={canSend}
          editing={Boolean(editing)}
          onCancelEdit={() => {
            setEditing(null);
            setStudyContext(undefined);
            setText("");
          }}
          models={models}
          loadingModels={loadingModels}
          model={model}
          effort={effort}
          onSelectModel={(nextModel, nextEffort) => {
            setModel(nextModel);
            setEffort(nextEffort);
          }}
          study={study}
          onToggleStudy={toggleStudyMode}
          quiz={quiz}
          onToggleQuiz={toggleQuizMode}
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
          selectedSources={selectedSources}
          evidenceOnly={evidenceOnly}
          onRemoveSource={(id) =>
            setSourceIds((prev) => prev.filter((x) => x !== id))
          }
          onClearSources={() => {
            setSourceIds([]);
            setEvidenceOnly(false);
          }}
          files={files}
          onAddFiles={(incoming) => {
            if (!isGuest) setFiles((prev) => [...prev, ...incoming]);
          }}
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
            </div>
          </ResizablePanel>

          {showDockedViewer && activeCitation && (
            <>
              <ResizableHandle withHandle className="chat-resize-handle" />
              <ResizablePanel
                id="citation-pane"
                defaultSize="48%"
                minSize="28%"
                className="chat-viewer-panel"
              >
                <PdfCitationViewer
                  citation={activeCitation}
                  mode="pane"
                  onClose={() => setActiveCitation(null)}
                />
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>

        {useSheetViewer && activeCitation && (
          <PdfCitationViewer
            citation={activeCitation}
            mode="sheet"
            onClose={() => setActiveCitation(null)}
          />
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
        readOnly={isGuest}
        signInHref={signInHref}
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
        onBatchToggleSources={(ids, selected) =>
          setSourceIds((prev) => {
            const next = new Set(prev);
            for (const id of ids) {
              if (selected) next.add(id);
              else next.delete(id);
            }
            return Array.from(next);
          })
        }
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
