"use client";
import {isStudyRetryableError, useStudy} from "../finals/useStudy";
import {initialPreferences, type Preferences} from "@/lib/chat/study";
import { finalizeCitationText } from "@/lib/chat/citations";
import {StudyOptions} from "./StudyOptions";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Menu, PanelLeftOpen, SquarePen, X } from "lucide-react";
import { accountSignInPath } from "@/lib/account-links";
import { chatDraftStorageKey, chatQuizStorageKey } from "@/lib/client-storage";
import { CHAT_AUTH_HEADER, CHAT_AUTH_SIGNED_IN } from "@/lib/chat/auth";
import { courseApi, courseLink } from "@/lib/finals/links";
import {
  chatSignInReturnTo,
  resolveInitialThreadId,
} from "@/lib/chat/thread-return";
import {
  chatErrorFromResponse,
  isAbortError,
  isAuthExpiredError,
  isTransientAuthOutageError,
  parseChatResponse,
  shouldClearPendingSend,
} from "./chat-errors";
import { TutorArchive } from "./TutorArchive";
import { loadTutorContext, type TutorCourse } from "./tutorContext";
import {
  hasGuestTutorSyncHost,
  noteGuestTutorActivity,
  subscribeGuestTutorSync,
  syncGuestTutor,
} from "./tutorSync";
import {
  classifyStudySyncStatus,
  resolveFollowUpAction,
} from "./tutor-status";
import { useIsMobile } from "@/hooks/use-mobile";
import { ScrollRegion } from "@/components/ui/scroll-region";
import { AppearanceControl } from "@/components/finals/Appearance";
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
  ResourceStatus,
  Skill,
  Thread,
} from "./types";
import {
  QUIZ_ELIGIBILITY_POLL_DELAYS_MS,
  applyQuizEligibility,
  directSendTitle,
  isCompactionStatus,
  mergeAttachments,
  mergeFinalizedMessage,
  patchThreadAfterDirect,
  shouldPollQuizEligibility,
  shouldReconcileDirectLocally,
  shouldReconcileWithOpen,
  upsertBranches,
  upsertThread,
} from "./reconciliation";
import {
  DRAFT_PERSIST_DEBOUNCE_MS,
  applySuggestedPromptDraft,
  beginEditDraft,
  cancelEditDraft,
  carryNewDraftToThread,
  createDebouncedDraftPersister,
  draftKey,
  hasDraftContent,
  isMatchingPendingSend,
  persistThreadDrafts,
  resolveResendRunId,
  restoreThreadDrafts,
  uploadSignatures,
  type DebouncedDraftPersister,
  type EditDraftStash,
  type ThreadDraft,
} from "./drafts";
import { createThreadSkillSync } from "./thread-skills";
import { decideOlderMessagesPage } from "./scroll-anchor";
import {
  buildRunAccountScope,
  buildRunOwnerScope,
  clearActiveRun,
  findPendingAssistant,
  hasLivePendingRun,
  loadActiveRun,
  mergeRecoveredMessages,
  mergeReplayDeltaText,
  purgeForeignActiveRuns,
  runBoundedThreadPoll,
  saveActiveRun,
  shouldFallbackToPollingAfterReplayStatus,
} from "./run-recovery";
import "./chat.css";

const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

type RetryTag =
  | "initial-threads"
  | "initial-models"
  | "refresh"
  | "models"
  | "open"
  | "send"
  | "regenerate"
  | "pin"
  | "thread-skills"
  | "load-older"
  | "grade"
  | "branch"
  | "extract"
  | "probe";

const THREAD_SEARCH_DEBOUNCE_MS = 250;

type RetryAction = {
  id: number;
  tag: RetryTag;
  run: () => void | Promise<void>;
};

type ErrorState = {
  message: string;
  tag?: RetryTag;
  retry?: RetryAction;
  authExpired?: boolean;
};

type PendingUpload = {
  file: File;
  attachmentId?: string;
  attached?: boolean;
  extracted: boolean;
};

type PendingSend = {
  runId: string;
  prompt: string;
  direct: boolean;
  startedNew: boolean;
  firstTurn: boolean;
  editing: string | null;
  extra: Record<string, unknown>;
  studyContext?: Message["studyContext"];
  model: string;
  effort: string;
  study: boolean;
  quiz: boolean;
  preferences: Preferences;
  skillIds: string[];
  threadSkillIds: string[];
  sourceIds: string[];
  evidenceOnly: boolean;
  ocr: boolean;
  selectedAttachmentIds: string[];
  uploads: PendingUpload[];
  threadId?: string;
};

type ThreadsResponse = {
  threads: Thread[];
};

type ThreadDetailResponse = {
  thread: Thread;
  messages: Message[];
  branches?: BranchRef[];
  checkpoints?: Checkpoint[];
  attachments?: AttachmentItem[];
  older?: boolean;
};

type ThreadMessagesResponse = {
  messages: Message[];
  older?: boolean;
};

type CreateThreadResponse = {
  thread?: Thread;
};

type ModelsResponse = {
  models: Model[];
  embedding?: EmbeddingInfo;
};

type SourcesResponse = {
  sources: CourseSource[];
};

type SkillsResponse = {
  skills: Skill[];
};

type IndexAttachmentResponse = {
  more?: boolean;
};

type ThreadAttachmentsResponse = {
  attachments?: AttachmentItem[];
};

function nowMs() {
  return Date.now();
}

function sameStudyContext(
  a?: Message["studyContext"],
  b?: Message["studyContext"],
) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.label === b.label && a.context === b.context;
}

export function ChatDesk({
  owner,
  userId,
  tutor,
  initialThread,
  embedded = false,
  returnTo,
}: {
  owner: boolean;
  userId?: string;
  tutor?: TutorCourse;
  initialThread?: string;
  embedded?: boolean;
  returnTo?: string;
}) {
  const apiBase = tutor ? courseApi(tutor.id) + "/tutor-chat" : "/api/chat";
  const expectsSignedIn = !tutor || tutor.signedIn;
  const runAccountScope = buildRunAccountScope({ accountId: userId, expectsSignedIn });
  const runOwnerScope = buildRunOwnerScope({
    accountId: userId,
    expectsSignedIn,
    tutorId: tutor?.id,
  });
  const getSessionStorage = () =>
    typeof window !== "undefined" ? window.sessionStorage : null;
  const chatAuthHeaders = expectsSignedIn
    ? { [CHAT_AUTH_HEADER]: CHAT_AUTH_SIGNED_IN }
    : undefined;
  const withChatAuthHeaders = (headers?: HeadersInit): Headers => {
    const next = new Headers(headers);
    if (expectsSignedIn) next.set(CHAT_AUTH_HEADER, CHAT_AUTH_SIGNED_IN);
    return next;
  };
  const draftStorageKey = chatDraftStorageKey(tutor?.id, userId);
  const initialThreadId = resolveInitialThreadId({
    tutorThread: tutor?.thread,
    initialThread,
  });
  const courseHref = tutor ? courseLink(tutor.id) : undefined;
  const reviewHref = tutor?.attempt ? courseHref + "?attempt=" + encodeURIComponent(tutor.attempt) +
    (tutor.question ? "&question=" + encodeURIComponent(tutor.question) : "") : undefined;
  const [sessionExpired, setSessionExpired] = useState(false);
  const [studyContext, setStudyContext] = useState<Message["studyContext"]>();
  const [loadingContext, setLoadingContext] = useState(Boolean(tutor?.question || tutor?.focus));
  const handoff = useRef(true);
  const threadsAwaitingTutorSyncRef = useRef(0);
  const skillsAwaitingTutorSyncRef = useRef(0);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [threadsStatus, setThreadsStatus] = useState<ResourceStatus>("loading");
  const [threadsError, setThreadsError] = useState("");
  const [searchingThreads, setSearchingThreads] = useState(false);
  const [loadingThreadId, setLoadingThreadId] = useState<string | null>(null);
  const [current, setCurrent] = useState<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [branches, setBranches] = useState<BranchRef[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [loadingModels, setLoadingModels] = useState(true);
  const [embeddingInfo, setEmbeddingInfo] = useState<EmbeddingInfo>();
  const [desktopHistoryCollapsed, setDesktopHistoryCollapsed] = useState(false);
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false);
  const isMobile = useIsMobile();
  const mobileHistoryButton = useRef<HTMLButtonElement>(null);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [text, setText] = useState("");
  const [pendingFollowPrompt, setPendingFollowPrompt] = useState<string | null>(
    null,
  );
  const [search, setSearch] = useState("");
  const [errorState, setErrorState] = useState<ErrorState | null>(null);
  const error = errorState?.message ?? "";
  const [busy, setBusy] = useState(false);
  const [streamingAssistantId, setStreamingAssistantId] = useState<
    string | null
  >(null);
  const [status, setStatus] = useState("");
  const desk=useStudy(tutor?.id??"");
  const [preferences,setPreferences]=useState(()=>initialPreferences(tutor?.mode));
  const [ocr,setOcr]=useState(false);
  const study = preferences.mode === "hint";
  const quiz = preferences.mode === "quiz";
  const [sources, setSources] = useState<CourseSource[]>([]);
  const [sourcesStatus, setSourcesStatus] = useState<ResourceStatus>("loading");
  const [sourcesError, setSourcesError] = useState("");
  const [sourceIds, setSourceIds] = useState<string[]>(()=>tutor?.documents?.map(d=>tutor.id+":"+d.id)??[]);
  const [evidenceOnly, setEvidenceOnly] = useState(Boolean(tutor?.documents?.length));
  const [skills, setSkills] = useState<Skill[]>([]);
  const [skillsStatus, setSkillsStatus] = useState<ResourceStatus>("loading");
  const [skillsError, setSkillsError] = useState("");
  const [skillIds, setSkillIds] = useState<string[]>([]);
  const [threadSkillIds, setThreadSkillIds] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, number>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [editStash, setEditStash] = useState<EditDraftStash | undefined>(
    undefined,
  );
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
  const recoveryAbortRef = useRef<AbortController | null>(null);
  const threadsLoadedRef = useRef(false);
  const threadsAbortRef = useRef<AbortController | null>(null);
  const threadsSeqRef = useRef(0);
  const threadsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const threadLoadAbortRef = useRef<AbortController | null>(null);
  const threadLoadSeqRef = useRef(0);
  const threadLoadTargetRef = useRef<string | null>(null);
  const sourcesStatusRef = useRef<ResourceStatus>("loading");
  const sourcesSeqRef = useRef(0);
  const skillsStatusRef = useRef<ResourceStatus>("loading");
  const skillsSeqRef = useRef(0);
  const quizEligibilityPolls = useRef<Set<string>>(new Set());
  const runRef = useRef<string | null>(null);
  const pendingSendRef = useRef<PendingSend | null>(null);
  const threadSkillIdsRef = useRef<string[]>([]);
  const threadSkillSyncRef = useRef(createThreadSkillSync());
  const draftsRef = useRef<Map<string, ThreadDraft>>(new Map());
  const draftBaselineRef = useRef("new");
  const draftDirtyRef = useRef(false);
  const [draftsReady, setDraftsReady] = useState(false);
  const [draftSyncSignal, setDraftSyncSignal] = useState(0);
  const [focusSignal, setFocusSignal] = useState(0);
  const thinkingStartRef = useRef<number | null>(null);
  const thinkingSecondsMap = useRef<Map<string, number>>(new Map());
  const deltaBufferRef = useRef("");
  const reasoningBufferRef = useRef("");
  const summaryBufferRef = useRef("");
  const streamFrameRef = useRef<number | null>(null);
  const activeAssistantIdRef = useRef("");
  const deskRef = useRef(desk);
  useEffect(() => {
    deskRef.current = desk;
  });

  const flushStreamBuffers = () => {
    if (streamFrameRef.current !== null) {
      cancelAnimationFrame(streamFrameRef.current);
      streamFrameRef.current = null;
    }
    const delta = deltaBufferRef.current;
    const reasoning = reasoningBufferRef.current;
    const summary = summaryBufferRef.current;
    deltaBufferRef.current = "";
    reasoningBufferRef.current = "";
    summaryBufferRef.current = "";
    if (delta || reasoning || summary) {
      const targetId = activeAssistantIdRef.current;
      if (targetId) {
        setMessages((m) => {
          const target = m.findIndex((x) => x.id === targetId);
          if (target < 0) return m;
          return m.map((x, j) =>
            j === target
              ? {
                  ...x,
                  ...(delta ? { text: x.text + delta } : {}),
                  ...(reasoning
                    ? { reasoning: (x.reasoning ?? "") + reasoning }
                    : {}),
                  ...(summary
                    ? {
                        reasoningSummary:
                          (x.reasoningSummary ?? "") + summary,
                      }
                    : {}),
                }
              : x,
          );
        });
      }
    }
    if (summary) setLiveSummary((x) => x + summary);
    if (reasoning) setLiveReasoning((x) => x + reasoning);
  };

  const scheduleStreamFlush = () => {
    if (streamFrameRef.current === null) {
      streamFrameRef.current = requestAnimationFrame(() => {
        streamFrameRef.current = null;
        flushStreamBuffers();
      });
    }
  };

  useEffect(() => {
    return () => {
      if (streamFrameRef.current !== null) {
        cancelAnimationFrame(streamFrameRef.current);
        streamFrameRef.current = null;
      }
    };
  }, []);

  const retrySeqRef = useRef(0);
  const busyRef = useRef(false);
  const searchRef = useRef(search);
  const modelRef = useRef(model);
  const currentRef = useRef(current);
  const messagesRef = useRef(messages);
  const sendRef = useRef<(extra?: Record<string, unknown>) => Promise<void>>(async () => {});
  const executeSendRef = useRef<(pending: PendingSend) => Promise<void>>(async () => {});
  const retryInitialRef = useRef<() => Promise<void>>(async () => {});
  const applyModelsRef = useRef<(data: ModelsResponse, preferKey?: string) => void>(() => {});
  const openRef = useRef<(id: string, switching?: boolean, keepSelection?: boolean) => Promise<Message[] | undefined>>(async () => undefined);
  const startStandaloneRecoveryRef = useRef<
    (
      threadId: string,
      opts?: { expectedRunId?: string; assistantId?: string },
    ) => Promise<void>
  >(async () => {});
  const saveCurrentDraftRef = useRef<() => void>(() => {});
  const mountedRef = useRef(true);

  const abortRecovery = () => {
    recoveryAbortRef.current?.abort();
    recoveryAbortRef.current = null;
  };

  useEffect(() => {
    purgeForeignActiveRuns(getSessionStorage(), runAccountScope);
  }, [runAccountScope]);

  useEffect(() => {
    searchRef.current = search;
    modelRef.current = model;
    currentRef.current = current;
    messagesRef.current = messages;
  }, [search, model, current, messages]);

  useEffect(() => {
    mountedRef.current = true;
    const threadSkillSync = threadSkillSyncRef.current;
    return () => {
      mountedRef.current = false;
      pendingSendRef.current = null;
      abortRecovery();
      abortRef.current?.abort();
      abortRef.current = null;
      if (threadsDebounceRef.current !== null) {
        clearTimeout(threadsDebounceRef.current);
        threadsDebounceRef.current = null;
      }
      threadsSeqRef.current += 1;
      threadsAbortRef.current?.abort();
      threadsAbortRef.current = null;
      threadLoadSeqRef.current += 1;
      threadLoadAbortRef.current?.abort();
      threadLoadAbortRef.current = null;
      threadLoadTargetRef.current = null;
      sourcesSeqRef.current += 1;
      skillsSeqRef.current += 1;
      threadSkillSync.reset();
    };
  }, []);

  const reportError = (
    message: string,
    retry?: Omit<RetryAction, "id">,
    tag?: RetryTag,
    authExpired = false,
    preservePendingSend = false,
  ) => {
    if (!mountedRef.current) return;
    if (
      shouldClearPendingSend({
        authExpired,
        retryTag: retry?.tag,
        preservePendingSend,
      })
    ) {
      pendingSendRef.current = null;
    }
    setErrorState((prev) => {
      if (
        !authExpired &&
        preservePendingSend &&
        pendingSendRef.current &&
        prev?.retry?.tag === "send"
      ) {
        return prev;
      }
      return {
        message,
        tag: authExpired ? undefined : (retry?.tag ?? tag),
        retry:
          authExpired || !retry
            ? undefined
            : { ...retry, id: ++retrySeqRef.current },
        authExpired,
      };
    });
  };

  const markSessionExpired = (message?: string) => {
    if (!mountedRef.current) return;
    saveCurrentDraftRef.current();
    setSessionExpired(true);
    reportError(
      message || "Your session expired. Sign in to continue.",
      undefined,
      undefined,
      true,
    );
  };

  const reportCaughtError = (
    caught: unknown,
    retry?: Omit<RetryAction, "id">,
    tag?: RetryTag,
    fallbackMessage = "Request failed",
  ) => {
    const message =
      caught instanceof Error && caught.message ? caught.message : fallbackMessage;
    if (isAuthExpiredError(caught)) {
      markSessionExpired(message);
      return;
    }
    reportError(message, retry, tag, false, isTransientAuthOutageError(caught));
  };

  const clearError = (keepPending = false) => {
    setErrorState(null);
    if (!keepPending) pendingSendRef.current = null;
  };

  const clearErrorFor = (...tags: RetryTag[]) => {
    setErrorState((prev) => {
      if (!prev || prev.authExpired || !prev.tag) return prev;
      return tags.includes(prev.tag) ? null : prev;
    });
  };

  const markDraftEdited = () => {
    draftDirtyRef.current = true;
  };

  const clearThreadErrors = () => {
    pendingSendRef.current = null;
    clearErrorFor("send", "regenerate", "open", "thread-skills");
  };

  const persistDrafts = () => {
    persistThreadDrafts(sessionStorage, draftStorageKey, draftsRef.current);
  };
  const persistDraftsRef = useRef<() => void>(() => {});
  const draftPersisterRef = useRef<DebouncedDraftPersister | null>(null);
  useIsomorphicLayoutEffect(() => {
    persistDraftsRef.current = persistDrafts;
    if (!draftPersisterRef.current) {
      draftPersisterRef.current = createDebouncedDraftPersister({
        persist: () => persistDraftsRef.current(),
        delayMs: DRAFT_PERSIST_DEBOUNCE_MS,
      });
    }
  });

  const scheduleDraftPersist = () => {
    draftPersisterRef.current?.schedule();
  };

  const flushPendingDraftPersist = () => {
    draftPersisterRef.current?.flush();
  };

  const flushDraftPersistNow = () => {
    if (draftPersisterRef.current) {
      draftPersisterRef.current.flushNow();
    } else {
      persistDrafts();
    }
  };

  const captureDraft = (
    forKey: string = draftKey(currentRef.current?.id),
  ): ThreadDraft => ({
    text,
    files,
    preferences,
    studyContext,
    editing,
    editStash,
    skillIds,
    ...(forKey === "new" && threadSkillIds.length > 0
      ? { threadSkillIds }
      : {}),
    sourceIds,
    evidenceOnly,
    selectedAttachments,
  });

  const saveDraftFor = (
    key: string,
    snapshot: ThreadDraft = captureDraft(key),
  ) => {
    if (hasDraftContent(snapshot)) {
      draftsRef.current.set(key, snapshot);
    } else {
      draftsRef.current.delete(key);
    }
    flushDraftPersistNow();
  };
  useEffect(() => {
    saveCurrentDraftRef.current = () => {
      saveDraftFor(draftKey(currentRef.current?.id));
      draftDirtyRef.current = false;
    };
  });

  const clearDraftFor = (key: string) => {
    draftsRef.current.delete(key);
    flushDraftPersistNow();
  };

  const applyDraft = (
    draft?: ThreadDraft,
    validAttachmentIds?: Set<string>,
    forKey: string = draftKey(currentRef.current?.id),
  ) => {
    draftBaselineRef.current = forKey;
    draftDirtyRef.current = false;
    setPendingFollowPrompt(null);
    if (draft) {
      setText(draft.text);
      setFiles(draft.files);
      setPreferences(draft.preferences);
      setStudyContext(draft.studyContext);
      setEditing(draft.editing);
      setEditStash(draft.editStash);
      setSkillIds(draft.skillIds);
      if (forKey === "new") {
        const nextThreadSkills = draft.threadSkillIds ?? [];
        threadSkillIdsRef.current = nextThreadSkills;
        setThreadSkillIds(nextThreadSkills);
      }
      setSourceIds(draft.sourceIds);
      setEvidenceOnly(draft.evidenceOnly);
      setSelectedAttachments(
        validAttachmentIds
          ? draft.selectedAttachments.filter((id) => validAttachmentIds.has(id))
          : draft.selectedAttachments,
      );
    } else {
      setText("");
      setFiles([]);
      setPreferences(initialPreferences());
      setStudyContext(undefined);
      setEditing(null);
      setEditStash(undefined);
      setSkillIds([]);
      if (forKey === "new") {
        threadSkillIdsRef.current = [];
        setThreadSkillIds([]);
      }
      setSourceIds([]);
      setEvidenceOnly(false);
      setSelectedAttachments([]);
    }
  };

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        const raw = sessionStorage.getItem(draftStorageKey);
        if (raw) {
          const next = restoreThreadDrafts(raw);
          draftsRef.current = next;
          const savedNew = next.get("new");
          if (
            savedNew &&
            !initialThreadId &&
            !tutor?.thread &&
            !tutor?.question &&
            !tutor?.focus
          ) {
            if (savedNew.text) setText((prev) => prev || savedNew.text);
            if (!tutor?.mode) setPreferences(savedNew.preferences);
            if (!tutor?.documents?.length) {
              setSourceIds(savedNew.sourceIds);
              setEvidenceOnly(savedNew.evidenceOnly);
            }
            setSkillIds(savedNew.skillIds);
            if (savedNew.threadSkillIds?.length) {
              threadSkillIdsRef.current = savedNew.threadSkillIds;
              setThreadSkillIds(savedNew.threadSkillIds);
            }
            if (savedNew.studyContext) setStudyContext(savedNew.studyContext);
          }
        }
      } catch {
        /* ignore malformed storage */
      }
      setDraftsReady(true);
    });
    return () => {
      active = false;
    };
  }, [draftStorageKey, initialThreadId, tutor?.thread, tutor?.question, tutor?.focus, tutor?.mode, tutor?.documents?.length]);

  useEffect(() => {
    if (!draftsReady || !draftDirtyRef.current) return;
    const key = draftKey(current?.id);
    if (draftBaselineRef.current !== key) return;
    draftDirtyRef.current = false;
    const snapshot: ThreadDraft = {
      text,
      files,
      preferences,
      studyContext,
      editing,
      editStash,
      skillIds,
      ...(key === "new" && threadSkillIds.length > 0
        ? { threadSkillIds }
        : {}),
      sourceIds,
      evidenceOnly,
      selectedAttachments,
    };
    if (hasDraftContent(snapshot)) {
      draftsRef.current.set(key, snapshot);
    } else {
      draftsRef.current.delete(key);
    }
    scheduleDraftPersist();
  }, [
    draftsReady,
    current?.id,
    text,
    files,
    preferences,
    studyContext,
    editing,
    editStash,
    skillIds,
    threadSkillIds,
    sourceIds,
    evidenceOnly,
    selectedAttachments,
    draftSyncSignal,
  ]);

  useEffect(() => {
    const flushLifecycleDraft = () => {
      if (draftDirtyRef.current) {
        saveCurrentDraftRef.current();
      } else {
        draftPersisterRef.current?.flush();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushLifecycleDraft();
      }
    };
    const onPageHide = () => {
      flushLifecycleDraft();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      flushLifecycleDraft();
    };
  }, [draftStorageKey]);

  const api = async <T = Record<string, unknown>>(
    path: string,
    options?: RequestInit,
  ): Promise<T> => {
    if (
      tutor?.signedIn &&
      !sessionExpired &&
      (path.startsWith("/threads?") || path === "/skills")
    ) {
      const isThreads = path.startsWith("/threads?");
      const isSkills = path === "/skills";
      if (isThreads) threadsAwaitingTutorSyncRef.current += 1;
      if (isSkills) skillsAwaitingTutorSyncRef.current += 1;
      try {
        await syncGuestTutor({ userId });
      } catch (e) {
        if (!hasGuestTutorSyncHost()) reportCaughtError(e);
      } finally {
        if (isThreads) {
          threadsAwaitingTutorSyncRef.current = Math.max(0, threadsAwaitingTutorSyncRef.current - 1);
        }
        if (isSkills) {
          skillsAwaitingTutorSyncRef.current = Math.max(0, skillsAwaitingTutorSyncRef.current - 1);
        }
      }
    }
    const r = await fetch(apiBase + path, {
      ...options,
      headers: withChatAuthHeaders(options?.headers),
    });
    if (r.ok && tutor && !tutor.signedIn && options?.method === "POST" && (path === "/threads" || path === "/skills"))
      noteGuestTutorActivity();
    try {
      return (await parseChatResponse(r)) as T;
    } catch (e) {
      if (isAuthExpiredError(e)) {
        markSessionExpired((e as Error).message);
      }
      throw e;
    }
  };

  const jsonReq = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const pollQuizEligibility = async (threadId: string, messageId: string) => {
    if (quizEligibilityPolls.current.has(messageId)) return;
    quizEligibilityPolls.current.add(messageId);
    try {
      for (const delay of QUIZ_ELIGIBILITY_POLL_DELAYS_MS) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (!mountedRef.current) return;
        try {
          const result = await api<{
            quizEligible?: boolean;
            pending?: boolean;
          }>("/threads/" + threadId + "/messages/" + messageId);
          if (typeof result.quizEligible !== "boolean") return;
          if (result.quizEligible) {
            setMessages((list) =>
              applyQuizEligibility(list, messageId, true),
            );
            return;
          }
          if (!result.pending) {
            setMessages((list) =>
              applyQuizEligibility(list, messageId, false),
            );
            return;
          }
        } catch {
          /* transient check failure: retry within the background window */
        }
      }
    } finally {
      quizEligibilityPolls.current.delete(messageId);
    }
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
      if (active && handoff.current) reportError((cause as Error).message);
    }).finally(() => { if (active) setLoadingContext(false); });
    return () => { active = false; };
  }, [tutor]);

  function resetDraft() {
    handoff.current = false;
    const key = draftKey(currentRef.current?.id);
    clearDraftFor(key);
    applyDraft(undefined, undefined, key);
    setAnswers({});
    setLiveUsage(null);
    setLiveReasoning("");
    setLiveSummary("");
    clearThreadErrors();
  }

  const loadThreads = async (
    query: string,
    options?: { showSearchIndicator?: boolean },
  ): Promise<boolean> => {
    if (threadsDebounceRef.current !== null) {
      clearTimeout(threadsDebounceRef.current);
      threadsDebounceRef.current = null;
    }
    threadsAbortRef.current?.abort();
    const controller = new AbortController();
    threadsAbortRef.current = controller;
    const seq = ++threadsSeqRef.current;
    const isColdLoad = !threadsLoadedRef.current;
    const showSpinner = Boolean(options?.showSearchIndicator) && !isColdLoad;
    if (isColdLoad) {
      setThreadsStatus("loading");
      setThreadsError("");
    } else {
      setThreadsStatus("ready");
      setThreadsError("");
      if (showSpinner) setSearchingThreads(true);
    }
    try {
      const d = await api<ThreadsResponse>(
        "/threads?q=" + encodeURIComponent(query),
        { signal: controller.signal },
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        seq !== threadsSeqRef.current
      ) {
        return false;
      }
      threadsLoadedRef.current = true;
      setThreads(d.threads);
      setThreadsStatus("ready");
      setThreadsError("");
      const existing = currentRef.current;
      if (existing) {
        const fresh = d.threads.find(
          (thread) => thread.id === existing.id,
        );
        if (fresh) {
          const next = { ...existing, ...fresh };
          currentRef.current = next;
          setCurrent((prev) =>
            prev && prev.id === fresh.id ? { ...prev, ...fresh } : prev,
          );
        }
      }
      clearErrorFor("initial-threads", "refresh");
      return true;
    } catch (e) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        seq !== threadsSeqRef.current ||
        isAbortError(e)
      ) {
        return false;
      }
      const message =
        e instanceof Error && e.message
          ? e.message
          : query.trim()
            ? "Could not search chats. Please try again."
            : "Could not load saved chats.";
      setThreadsStatus("error");
      setThreadsError(message);
      return false;
    } finally {
      if (threadsAbortRef.current === controller) {
        threadsAbortRef.current = null;
        if (mountedRef.current) setSearchingThreads(false);
      }
    }
  };

  const refresh = async () => {
    await loadThreads(searchRef.current);
  };

  const applyThinkingSeconds = (list: Message[]) =>
    list.map((m) => {
      const secs = thinkingSecondsMap.current.get(m.id);
      return secs ? { ...m, thinkingSeconds: secs } : m;
    });

  const invalidateThreadLoad = () => {
    threadLoadSeqRef.current += 1;
    threadLoadAbortRef.current?.abort();
    threadLoadAbortRef.current = null;
    threadLoadTargetRef.current = null;
    setLoadingThreadId(null);
  };

  const setSourcesState = (nextStatus: ResourceStatus, message = "") => {
    sourcesStatusRef.current = nextStatus;
    setSourcesStatus(nextStatus);
    setSourcesError(message);
  };

  const setSkillsState = (nextStatus: ResourceStatus, message = "") => {
    skillsStatusRef.current = nextStatus;
    setSkillsStatus(nextStatus);
    setSkillsError(message);
  };

  const loadSources = async (): Promise<boolean> => {
    const seq = ++sourcesSeqRef.current;
    setSourcesState("loading");
    try {
      const d = await api<SourcesResponse>("/sources");
      if (!mountedRef.current || seq !== sourcesSeqRef.current) return false;
      setSources(d.sources);
      setSourcesState("ready");
      return true;
    } catch (e) {
      if (!mountedRef.current || seq !== sourcesSeqRef.current) return false;
      const message =
        e instanceof Error && e.message
          ? e.message
          : "Could not load course materials.";
      setSourcesState("error", message);
      return false;
    }
  };

  const loadSkills = async (): Promise<boolean> => {
    const seq = ++skillsSeqRef.current;
    setSkillsState("loading");
    try {
      const d = await api<SkillsResponse>("/skills");
      if (!mountedRef.current || seq !== skillsSeqRef.current) return false;
      setSkills(d.skills);
      setSkillsState("ready");
      return true;
    } catch (e) {
      if (!mountedRef.current || seq !== skillsSeqRef.current) return false;
      const message =
        e instanceof Error && e.message
          ? e.message
          : "Could not load custom skills.";
      setSkillsState("error", message);
      return false;
    }
  };

  const open = async (
    id: string,
    switching = false,
    keepSelection = false,
  ) => {
    if (switching || (currentRef.current?.id && currentRef.current.id !== id)) {
      abortRecovery();
    }
    if (switching) {
      if (draftDirtyRef.current) {
        saveDraftFor(draftKey(currentRef.current?.id));
        draftDirtyRef.current = false;
      } else {
        flushPendingDraftPersist();
      }
    }
    threadLoadAbortRef.current?.abort();
    const controller = new AbortController();
    threadLoadAbortRef.current = controller;
    const seq = ++threadLoadSeqRef.current;
    threadLoadTargetRef.current = id;
    setLoadingThreadId(switching ? id : null);
    try {
      const d = await api<ThreadDetailResponse>("/threads/" + id, {
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        seq !== threadLoadSeqRef.current
      ) {
        return undefined;
      }
      const nextAttachments: AttachmentItem[] = d.attachments || [];
      currentRef.current = d.thread;
      draftBaselineRef.current = id;
      setCurrent(d.thread);
      const serverThreadSkillIds = d.thread.threadSkillIds || [];
      threadSkillSyncRef.current.syncConfirmed(
        d.thread.id,
        serverThreadSkillIds,
      );
      if (!threadSkillSyncRef.current.hasPending(d.thread.id)) {
        threadSkillIdsRef.current = serverThreadSkillIds;
        setThreadSkillIds(serverThreadSkillIds);
      }
      setMessages(applyThinkingSeconds(d.messages));
      setBranches(d.branches || []);
      setCheckpoints(d.checkpoints || []);
      setOlder(Boolean(d.older));
      setLiveReasoning("");
      setLiveSummary("");
      setLiveUsage(null);
      setAttachments(nextAttachments);
      if (switching) {
        handoff.current = false;
        clearThreadErrors();
        applyDraft(
          draftsRef.current.get(id),
          new Set(nextAttachments.map((a) => a.id)),
          id,
        );
      } else {
        if (keepSelection) {
          const validIds = new Set(nextAttachments.map((a) => a.id));
          setSelectedAttachments((prev) =>
            prev.filter((attachmentId) => validIds.has(attachmentId)),
          );
        } else {
          setSelectedAttachments([]);
        }
        clearErrorFor("open");
      }
      try { setAnswers(JSON.parse(localStorage.getItem(chatQuizStorageKey(id, userId))??"{}")??{}); } catch {setAnswers({});}
      if (hasLivePendingRun(d.thread, d.messages)) {
        if (!sessionExpired && !busyRef.current) {
          void startStandaloneRecoveryRef.current(d.thread.id, {
            expectedRunId: d.thread.activeRunId ?? undefined,
            assistantId: findPendingAssistant(d.messages)?.id,
          });
        }
      } else {
        clearActiveRun(getSessionStorage(), runOwnerScope, d.thread.id);
      }
      return d.messages as Message[];
    } catch (e) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        seq !== threadLoadSeqRef.current ||
        isAbortError(e)
      ) {
        return undefined;
      }
      reportCaughtError(e, {
        tag: "open",
        run: () => void openRef.current(id, switching, keepSelection),
      });
    } finally {
      if (threadLoadAbortRef.current === controller) {
        threadLoadAbortRef.current = null;
      }
      if (mountedRef.current && seq === threadLoadSeqRef.current) {
        threadLoadTargetRef.current = null;
        setLoadingThreadId(null);
      }
    }
  };
  useEffect(() => {
    openRef.current = open;
  });

  const applyModels = (d: ModelsResponse, preferKey?: string) => {
    const next = d.models.map((m) =>
      m.label === "DeepSeek V4.1 Flash 1017"
        ? { ...m, label: "DeepSeek V4.1 Flash 1214" }
        : m,
    );
    setModels(next);
    setEmbeddingInfo(d.embedding);
    const currentValid = next.find(
      (x) => x.key === (preferKey ?? modelRef.current) && x.status === "verified",
    );
    const fallback = next.find((x) => x.status === "verified");
    const chosen = currentValid ?? fallback;
    if (chosen) {
      setModel(chosen.key);
      modelRef.current = chosen.key;
      setEffort((prev) => {
        if (chosen.efforts.includes(prev)) return prev;
        if (tutor && chosen.efforts.includes("off")) return "off";
        return chosen.defaultEffort;
      });
    }
  };
  useEffect(() => {
    applyModelsRef.current = applyModels;
  });

  const loadModels = async (preferKey?: string) => {
    setLoadingModels(true);
    try {
      const d = await api<ModelsResponse>("/models");
      applyModelsRef.current(d, preferKey);
      clearErrorFor("models");
    } catch (e) {
      reportCaughtError(e, {
        tag: "models",
        run: () => void loadModels(preferKey),
      });
    } finally {
      setLoadingModels(false);
    }
  };

  const retryInitial = async () => {
    clearErrorFor("initial-threads", "initial-models");
    setLoadingModels(true);
    const sourcesPromise =
      sourcesStatusRef.current === "error"
        ? loadSources()
        : Promise.resolve(true);
    const skillsPromise =
      skillsStatusRef.current === "error"
        ? loadSkills()
        : Promise.resolve(true);
    const threadsPromise = loadThreads(searchRef.current, {
      showSearchIndicator: threadsLoadedRef.current,
    });
    const [modelsResult] = await Promise.allSettled([
      api<ModelsResponse>("/models"),
      threadsPromise,
      sourcesPromise,
      skillsPromise,
    ]);
    if (modelsResult.status === "fulfilled") {
      applyModelsRef.current(modelsResult.value);
      clearErrorFor("initial-models");
    }
    setLoadingModels(false);
    if (modelsResult.status === "rejected") {
      reportCaughtError(
        modelsResult.reason,
        {
          tag: "initial-models",
          run: () => void retryInitialRef.current(),
        },
        undefined,
        "Could not load chat",
      );
    } else {
      clearErrorFor("initial-threads", "initial-models");
    }
  };
  useEffect(() => {
    retryInitialRef.current = retryInitial;
  });

  const readInitial=useEffectEvent(<T = Record<string, unknown>>(path:string)=>api<T>(path));
  const openSaved=useEffectEvent((id:string)=>open(id, true));
  const reportInitialError = useEffectEvent(
    (caught: unknown, retry: Omit<RetryAction, "id">) =>
      reportCaughtError(caught, retry),
  );
  const refreshAfterTutorImport = useEffectEvent(() => {
    if (!tutor?.signedIn || sessionExpired || !mountedRef.current) return;
    if (threadsAwaitingTutorSyncRef.current === 0) {
      void refresh();
    }
    if (skillsAwaitingTutorSyncRef.current === 0) {
      void api<SkillsResponse>("/skills")
        .then((d) => {
          if (mountedRef.current) setSkills(d.skills);
        })
        .catch(() => {});
    }
  });
  useEffect(() => {
    if (!tutor?.signedIn) return;
    return subscribeGuestTutorSync((result) => {
      if (result.status === "imported") {
        refreshAfterTutorImport();
      }
    });
  }, [tutor?.signedIn]);
  const runThreadsSearch = useEffectEvent(
    (query: string, showSearchIndicator: boolean) =>
      loadThreads(query, { showSearchIndicator }),
  );
  useEffect(() => {
    let active = true;
    if (threadsDebounceRef.current !== null) {
      clearTimeout(threadsDebounceRef.current);
      threadsDebounceRef.current = null;
    }
    if (search === "") {
      threadsSeqRef.current += 1;
      threadsAbortRef.current?.abort();
      threadsAbortRef.current = null;
      queueMicrotask(() => {
        if (active) {
          void runThreadsSearch("", threadsLoadedRef.current);
        }
      });
    } else {
      threadsSeqRef.current += 1;
      threadsAbortRef.current?.abort();
      threadsAbortRef.current = null;
      threadsDebounceRef.current = setTimeout(() => {
        threadsDebounceRef.current = null;
        if (active) {
          void runThreadsSearch(search, true);
        }
      }, THREAD_SEARCH_DEBOUNCE_MS);
    }
    return () => {
      active = false;
      if (threadsDebounceRef.current !== null) {
        clearTimeout(threadsDebounceRef.current);
        threadsDebounceRef.current = null;
      }
      threadsSeqRef.current += 1;
      threadsAbortRef.current?.abort();
      threadsAbortRef.current = null;
    };
  }, [search]);

  useEffect(() => {
    if (!draftsReady || !initialThreadId) return;
    if (currentRef.current?.id === initialThreadId) return;
    let active = true;
    queueMicrotask(() => {
      if (active && currentRef.current?.id !== initialThreadId) {
        void openSaved(initialThreadId);
      }
    });
    return () => {
      active = false;
    };
  }, [draftsReady, initialThreadId]);

  useEffect(() => {
    let active = true;
    void readInitial<ModelsResponse>("/models")
      .then((d) => {
        if (!active) return;
        applyModelsRef.current(d);
        clearErrorFor("initial-models");
      })
      .catch((e) => {
        if (active) {
          reportInitialError(e, {
            tag: "initial-models",
            run: () => void retryInitialRef.current(),
          });
        }
      })
      .finally(() => {
        if (active) setLoadingModels(false);
      });
    const sourcesSeq = ++sourcesSeqRef.current;
    void readInitial<SourcesResponse>("/sources")
      .then((d) => {
        if (!active || sourcesSeq !== sourcesSeqRef.current) return;
        setSources(d.sources);
        setSourcesState("ready");
      })
      .catch((e) => {
        if (!active || sourcesSeq !== sourcesSeqRef.current) return;
        const message =
          e instanceof Error && e.message
            ? e.message
            : "Could not load course materials.";
        setSourcesState("error", message);
      });
    const skillsSeq = ++skillsSeqRef.current;
    void readInitial<SkillsResponse>("/skills")
      .then((d) => {
        if (!active || skillsSeq !== skillsSeqRef.current) return;
        setSkills(d.skills);
        setSkillsState("ready");
      })
      .catch((e) => {
        if (!active || skillsSeq !== skillsSeqRef.current) return;
        const message =
          e instanceof Error && e.message
            ? e.message
            : "Could not load custom skills.";
        setSkillsState("error", message);
      });
    return () => {
      active = false;
      sourcesSeqRef.current += 1;
      skillsSeqRef.current += 1;
    };
  }, [tutor]);

  const create = (archived?: string) => {
    if (busy) return;
    abortRecovery();
    const wasLoadingThread = Boolean(threadLoadTargetRef.current);
    invalidateThreadLoad();
    if (current) {
      if (draftDirtyRef.current) {
        saveDraftFor(current.id);
        draftDirtyRef.current = false;
      } else {
        flushPendingDraftPersist();
      }
      if (archived) {
        handoff.current = false;
        applyDraft(undefined, undefined, "new");
        setStudyContext({ label: "Earlier tutor chat", context: archived });
      } else {
        handoff.current = false;
        applyDraft(draftsRef.current.get("new"), undefined, "new");
      }
    } else {
      handoff.current = false;
      if (archived) {
        resetDraft();
        setStudyContext({ label: "Earlier tutor chat", context: archived });
      } else if (!wasLoadingThread) {
        resetDraft();
      }
    }
    setCurrent(null);
    currentRef.current = null;
    setMessages([]);
    setBranches([]);
    setCheckpoints([]);
    setAttachments([]);
    setAnswers({});
    setOlder(false);
    setLiveUsage(null);
    setLiveReasoning("");
    setLiveSummary("");
    thinkingStartRef.current = null;
    clearThreadErrors();
    setMobileHistoryOpen(false);
    setFocusSignal((n) => n + 1);
  };

  const indexAttachmentInBackground = (
    threadId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ) => {
    void (async () => {
      try {
        for (let n = 0; n < 20; n++) {
          if (signal?.aborted || !mountedRef.current) break;
          const result = await api<IndexAttachmentResponse>(
            "/threads/" + threadId + "/index",
            {
              ...jsonReq({ id: attachmentId }),
              signal,
            },
          );
          if (!result.more) break;
        }
      } catch {
        /* lexical retrieval remains available */
      }
    })();
  };

  const applyRecoveredThreadDetail = (d: ThreadDetailResponse) => {
    if (!mountedRef.current || currentRef.current?.id !== d.thread.id) return;
    currentRef.current = d.thread;
    setCurrent(d.thread);
    setMessages((prev) =>
      applyThinkingSeconds(mergeRecoveredMessages(prev, d.messages)),
    );
    if (d.branches) setBranches(d.branches);
    if (d.checkpoints) setCheckpoints(d.checkpoints);
    if (typeof d.older === "boolean") setOlder(d.older);
    if (d.attachments) setAttachments(d.attachments);
  };

  const runRecoveryLoop = async (
    threadId: string,
    controller: AbortController,
    opts?: {
      assistantId?: string;
      expectedRunId?: string;
      inMemoryPayload?: Record<string, unknown>;
      checkImmediatelyOnPoll?: boolean;
    },
  ): Promise<void> => {
    const signal = controller.signal;
    const isStillTargetThread = () =>
      mountedRef.current &&
      !signal.aborted &&
      currentRef.current?.id === threadId;

    if (!isStillTargetThread()) return;

    let targetAssistantId = opts?.assistantId ?? "";
    const cached = loadActiveRun(getSessionStorage(), runOwnerScope, threadId);
    const replayPayload =
      cached && (!opts?.expectedRunId || cached.runId === opts.expectedRunId)
        ? cached.payload
        : opts?.inMemoryPayload;

    if (replayPayload) {
      setStatus("Reconnecting…");
      try {
        const r = await fetch(apiBase + "/threads/" + threadId + "/runs", {
          ...jsonReq(replayPayload),
          headers: withChatAuthHeaders({ "Content-Type": "application/json" }),
          signal,
        });
        if (!isStillTargetThread()) return;
        if (r.status === 401) {
          const authErr = await chatErrorFromResponse(
            r,
            "Your session expired. Sign in to continue.",
          );
          markSessionExpired(authErr.message);
          return;
        }
        if (r.ok && r.body) {
          const reader = r.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let replayText = "";
          let replayAssistantId = targetAssistantId || cached?.assistantId || "";
          while (true) {
            const packet = await reader.read().catch((err) => {
              if (signal.aborted) throw err;
              return { value: undefined, done: true };
            });
            if (packet.done) break;
            if (!isStillTargetThread()) return;
            buffer = (
              buffer + decoder.decode(packet.value, { stream: true })
            ).replace(/\r\n/g, "\n");
            let idx: number;
            while ((idx = buffer.indexOf("\n\n")) >= 0) {
              const block = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              const event = block.match(/^event: (.+)$/m)?.[1];
              const raw = block.match(/^data: (.+)$/m)?.[1];
              if (!raw) continue;
              const d = JSON.parse(raw);
              if (event === "start") {
                runRef.current = d.runId;
                replayAssistantId = d.assistantId;
                targetAssistantId = d.assistantId;
                activeAssistantIdRef.current = d.assistantId;
                setStreamingAssistantId(d.assistantId);
                setMessages((m) =>
                  m.some((x) => x.id === d.assistantId)
                    ? m
                    : [
                        ...m,
                        {
                          id: d.assistantId,
                          parentId: d.userId,
                          role: "assistant",
                          text: "",
                          status: "pending",
                        },
                      ],
                );
              }
              if (event === "delta" && typeof d.text === "string") {
                setStatus((s) => (s ? "" : s));
                replayText += d.text;
                const mergedId = replayAssistantId;
                const accumulated = replayText;
                if (mergedId) {
                  setMessages((m) =>
                    m.map((x) =>
                      x.id === mergedId
                        ? {
                            ...x,
                            text: mergeReplayDeltaText(x.text, accumulated),
                          }
                        : x,
                    ),
                  );
                }
              }
              if (event === "done") {
                setStreamingAssistantId(null);
                clearActiveRun(getSessionStorage(), runOwnerScope, threadId);
                const completed = d.message as Message;
                const secs = thinkingSecondsMap.current.get(completed.id);
                setMessages((m) => mergeFinalizedMessage(m, completed, secs));
                if (currentRef.current?.id === threadId) {
                  const updatedThread: Thread = {
                    ...currentRef.current,
                    headId: completed.id,
                    activeRunId: null,
                  };
                  currentRef.current = updatedThread;
                  setCurrent((prev) =>
                    prev && prev.id === threadId ? updatedThread : prev,
                  );
                }
                setThreads((prev) =>
                  prev.map((t) =>
                    t.id === threadId
                      ? { ...t, headId: completed.id, activeRunId: null }
                      : t,
                  ),
                );
                clearErrorFor("regenerate");
                if (shouldPollQuizEligibility(completed)) {
                  void pollQuizEligibility(threadId, completed.id);
                }
                if (isStillTargetThread()) await refresh();
                return;
              }
              if (event === "error") {
                setStreamingAssistantId(null);
                break;
              }
            }
          }
          setStreamingAssistantId(null);
        } else if (!r.ok && !shouldFallbackToPollingAfterReplayStatus(r.status)) {
          /* fall through to read-only polling reconciliation */
        }
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return;
        if (isAuthExpiredError(err)) {
          markSessionExpired((err as Error).message);
          return;
        }
        /* transient replay failure: fall back to bounded polling */
      }
    }

    if (!isStillTargetThread()) return;
    setStreamingAssistantId(null);
    setStatus("Finishing response…");

    const fetchDetail = (sig: AbortSignal) =>
      api<ThreadDetailResponse>("/threads/" + threadId, { signal: sig });

    if (opts?.checkImmediatelyOnPoll) {
      try {
        const immediate = await fetchDetail(signal);
        if (!isStillTargetThread()) return;
        applyRecoveredThreadDetail(immediate);
        if (!hasLivePendingRun(immediate.thread, immediate.messages)) {
          clearActiveRun(getSessionStorage(), runOwnerScope, threadId);
          clearErrorFor("regenerate");
          const finalAssistant =
            immediate.messages.find((m) => m.id === targetAssistantId) ??
            immediate.messages.findLast((m) => m.role === "assistant");
          if (finalAssistant && shouldPollQuizEligibility(finalAssistant)) {
            void pollQuizEligibility(threadId, finalAssistant.id);
          }
          if (
            finalAssistant &&
            (finalAssistant.status === "interrupted" ||
              finalAssistant.status === "error")
          ) {
            reportError("The response was interrupted. Regenerate to try again.", {
              tag: "regenerate",
              run: () =>
                void sendRef.current({ regenerateId: finalAssistant.id }),
            });
          }
          await refresh();
          return;
        }
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return;
        if (isAuthExpiredError(err)) return;
      }
    }

    const result = await runBoundedThreadPoll({
      signal,
      fetchDetail,
      onUpdate: (detail) => {
        if (!isStillTargetThread()) return;
        if (detail.thread.activeRunId && !runRef.current) {
          runRef.current = detail.thread.activeRunId;
        }
        applyRecoveredThreadDetail(detail);
      },
    });

    if (!isStillTargetThread()) return;
    if (result.status === "auth-expired" || result.status === "aborted") {
      return;
    }

    clearActiveRun(getSessionStorage(), runOwnerScope, threadId);

    if (result.status === "completed") {
      clearErrorFor("regenerate");
      const finalAssistant =
        result.detail.messages.find((m) => m.id === targetAssistantId) ??
        result.detail.messages.findLast((m) => m.role === "assistant");
      if (finalAssistant && shouldPollQuizEligibility(finalAssistant)) {
        void pollQuizEligibility(threadId, finalAssistant.id);
      }
      if (
        finalAssistant &&
        (finalAssistant.status === "interrupted" ||
          finalAssistant.status === "error")
      ) {
        reportError("The response was interrupted. Regenerate to try again.", {
          tag: "regenerate",
          run: () => void sendRef.current({ regenerateId: finalAssistant.id }),
        });
      }
      await refresh();
      return;
    }

    await refresh();
  };

  const startStandaloneRecovery = async (
    threadId: string,
    opts?: { expectedRunId?: string; assistantId?: string },
  ) => {
    if (busyRef.current || !mountedRef.current) return;
    abortRecovery();
    busyRef.current = true;
    setBusy(true);
    const controller = new AbortController();
    recoveryAbortRef.current = controller;
    abortRef.current = controller;
    if (opts?.expectedRunId) runRef.current = opts.expectedRunId;
    if (opts?.assistantId) activeAssistantIdRef.current = opts.assistantId;
    try {
      await runRecoveryLoop(threadId, controller, opts);
    } finally {
      activeAssistantIdRef.current = "";
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
        setStreamingAssistantId(null);
        setStatus("");
      }
      if (recoveryAbortRef.current === controller) {
        recoveryAbortRef.current = null;
      }
      if (abortRef.current === controller) abortRef.current = null;
      runRef.current = null;
    }
  };
  useEffect(() => {
    startStandaloneRecoveryRef.current = startStandaloneRecovery;
  });

  const executeSend = async (pending: PendingSend) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setStatus("");
    const controller = new AbortController();
    abortRef.current = controller;
    const priorHeadId = currentRef.current?.headId ?? null;
    const isEdit = Boolean(pending.editing || pending.extra.editId);
    let compacted = false;
    const localReconcile = () =>
      shouldReconcileDirectLocally({
        direct: pending.direct,
        editing: isEdit,
        compacted,
      });
    let activeAssistantId = "";
    let activeUserId = "";
    let ended = false;
    let receivedDone = false;
    let extractingAttachmentId: string | null = null;
    const ensureActive = () => {
      controller.signal.throwIfAborted();
      if (!mountedRef.current)
        throw new DOMException("Unmounted", "AbortError");
    };
    try {
      ensureActive();
      if (!pending.threadId) {
        const d = await api<CreateThreadResponse>("/threads", {
          ...jsonReq({ title: pending.studyContext?.label.slice(0, 120) }),
          signal: controller.signal,
        });
        ensureActive();
        if (!d.thread?.id) throw Error("Could not create chat");
        const created = d.thread;
        pending.threadId = created.id;
        currentRef.current = created;
        draftBaselineRef.current = created.id;
        draftDirtyRef.current = false;
        // Hand the unsent prompt over to the created thread instead of dropping it, so a
        // failed run request never loses what the learner typed.
        carryNewDraftToThread(
          draftsRef.current,
          draftKey(created.id),
          captureDraft("new"),
        );
        flushDraftPersistNow();
        setCurrent(created);
        threadSkillSyncRef.current.syncConfirmed(
          created.id,
          pending.threadSkillIds,
        );
        if (!searchRef.current.trim()) {
          setThreads((prev) => upsertThread(prev, created));
        }
      }
      const threadId = pending.threadId;
      if (!threadId) throw Error("Could not create chat");
      ensureActive();
      clearError(true);
      setLiveReasoning("");
      setLiveSummary("");
      setLiveUsage(null);
      thinkingStartRef.current = null;

      for (const upload of pending.uploads) {
        if (upload.extracted) continue;
        ensureActive();
        const { uploadExtraction, videoDuration } = await import("./extract");
        ensureActive();
        if (!upload.attachmentId) {
          setStatus("Uploading files…");
          const duration = await videoDuration(upload.file);
          ensureActive();
          upload.attachmentId = await uploadFile(
            threadId,
            upload.file,
            duration,
            apiBase,
            controller.signal,
            chatAuthHeaders,
            userId,
          );
          ensureActive();
        }
        const attachmentId = upload.attachmentId;
        if (!upload.attached) {
          upload.attached = true;
          pending.selectedAttachmentIds = [
            ...new Set([...pending.selectedAttachmentIds, attachmentId]),
          ];
          setFiles((prev) => prev.filter((file) => file !== upload.file));
          setSelectedAttachments((prev) =>
            prev.includes(attachmentId) ? prev : [...prev, attachmentId],
          );
          setAttachments((prev) =>
            prev.some((item) => item.id === attachmentId)
              ? prev
              : [
                  ...prev,
                  {
                    id: attachmentId,
                    name: upload.file.name,
                    status: "processing",
                    mimeType:
                      upload.file.type || "application/octet-stream",
                  },
                ],
          );
          if (pending.startedNew) {
            const newDraft = draftsRef.current.get("new");
            if (newDraft?.files.includes(upload.file)) {
              const filesLeft = newDraft.files.filter(
                (file) => file !== upload.file,
              );
              if (hasDraftContent({ ...newDraft, files: filesLeft })) {
                draftsRef.current.set("new", {
                  ...newDraft,
                  files: filesLeft,
                });
              } else {
                draftsRef.current.delete("new");
              }
              flushDraftPersistNow();
            }
          }
          markDraftEdited();
          setDraftSyncSignal((n) => n + 1);
        } else {
          setAttachments((prev) =>
            prev.map((item) =>
              item.id === attachmentId
                ? { ...item, status: "processing" }
                : item,
            ),
          );
        }
        extractingAttachmentId = attachmentId;
        setStatus("Reading " + upload.file.name + "…");
        await uploadExtraction(
          threadId,
          attachmentId,
          upload.file,
          apiBase,
          {
            ocr: pending.ocr,
            progress: setStatus,
            signal: controller.signal,
            headers: chatAuthHeaders,
          },
        );
        extractingAttachmentId = null;
        ensureActive();
        upload.extracted = true;
        setAttachments((prev) =>
          prev.map((item) =>
            item.id === attachmentId
              ? { ...item, status: "ready" }
              : item,
          ),
        );
        indexAttachmentInBackground(threadId, attachmentId, controller.signal);
      }

      ensureActive();
      const uploadedIds = pending.uploads.flatMap((upload) =>
        upload.extracted && upload.attachmentId ? [upload.attachmentId] : [],
      );
      if (uploadedIds.length) {
        const uploadedFiles = new Set(pending.uploads.map((upload) => upload.file));
        setFiles((prev) => prev.filter((file) => !uploadedFiles.has(file)));
        setSelectedAttachments((prev) => [
          ...new Set([...prev, ...uploadedIds]),
        ]);
        pending.selectedAttachmentIds = [
          ...new Set([...pending.selectedAttachmentIds, ...uploadedIds]),
        ];
      }

      ensureActive();
      setStatus("Preparing response…");
      const runPayload: Record<string, unknown> = {
        id: pending.runId,
        text: pending.direct ? pending.prompt || undefined : undefined,
        studyContext: pending.direct ? pending.studyContext : undefined,
        model: pending.model,
        effort: pending.effort,
        study: pending.study,
        quiz: pending.quiz,
        preferences: pending.preferences,
        skillIds: pending.skillIds,
        threadSkillIds: pending.threadSkillIds,
        sourceIds: pending.sourceIds,
        attachmentIds: pending.selectedAttachmentIds,
        evidenceOnly: pending.evidenceOnly,
        ...pending.extra,
      };
      const r = await fetch(apiBase + "/threads/" + threadId + "/runs", {
        ...jsonReq(runPayload),
        headers: withChatAuthHeaders({ "Content-Type": "application/json" }),
        signal: controller.signal,
      });
      if (!r.ok) {
        throw await chatErrorFromResponse(r, "Could not start response");
      }
      if (!r.body) throw Error("Streaming unavailable");
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      activeAssistantIdRef.current = "";
      deltaBufferRef.current = "";
      reasoningBufferRef.current = "";
      summaryBufferRef.current = "";
      if (streamFrameRef.current !== null) {
        cancelAnimationFrame(streamFrameRef.current);
        streamFrameRef.current = null;
      }
      while (true) {
        const packet = await reader.read().catch((error) => {
          if (controller.signal.aborted || !activeAssistantId) throw error;
          return { value: undefined, done: true };
        });
        if (packet.done) break;
        if (controller.signal.aborted || !mountedRef.current) return;
        buffer = (
          buffer + decoder.decode(packet.value, { stream: true })
        ).replace(/\r\n/g, "\n");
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
            activeUserId = d.userId;
            activeAssistantIdRef.current = d.assistantId;
            setStreamingAssistantId(d.assistantId);
            pendingSendRef.current = null;
            saveActiveRun(getSessionStorage(), runOwnerScope, {
              threadId,
              runId: d.runId,
              assistantId: d.assistantId,
              payload: runPayload,
              savedAt: nowMs(),
            });
            if (currentRef.current?.id === threadId) {
              const withActiveRun: Thread = {
                ...currentRef.current,
                activeRunId: d.runId,
              };
              currentRef.current = withActiveRun;
              setCurrent((prev) =>
                prev && prev.id === threadId ? withActiveRun : prev,
              );
            }
            const snapshotAttachments = new Set(
              pending.selectedAttachmentIds,
            );
            setSelectedAttachments((prev) =>
              prev.filter((id) => !snapshotAttachments.has(id)),
            );
            if (pending.direct) {
              if (pending.startedNew) clearDraftFor("new");
              const snapshotFiles = new Set(
                pending.uploads.map((upload) => upload.file),
              );
              const snapshotSkills = new Set(pending.skillIds);
              setText((prev) => (prev === pending.prompt ? "" : prev));
              setEditing((prev) =>
                prev === pending.editing ? null : prev,
              );
              if (pending.editing) {
                setEditStash(undefined);
              }
              setStudyContext((prev) =>
                sameStudyContext(prev, pending.studyContext)
                  ? undefined
                  : prev,
              );
              setFiles((prev) =>
                prev.filter((file) => !snapshotFiles.has(file)),
              );
              setSkillIds((prev) =>
                prev.filter((id) => !snapshotSkills.has(id)),
              );
              setMessages((m) => {
                let next = m;
                const userMessage = {
                  id: d.userId,
                  parentId: priorHeadId,
                  role: "user",
                  text: pending.prompt,
                  studyContext: pending.studyContext,
                };
                if (next.some((x) => x.id === d.userId)) {
                  next = next.map((x) =>
                    x.id === d.userId ? { ...x, ...userMessage } : x,
                  );
                } else {
                  const assistantIndex = next.findIndex(
                    (x) => x.id === d.assistantId,
                  );
                  next =
                    assistantIndex >= 0
                      ? [
                          ...next.slice(0, assistantIndex),
                          userMessage,
                          ...next.slice(assistantIndex),
                        ]
                      : [...next, userMessage];
                }
                if (next.some((x) => x.id === d.assistantId)) {
                  next = next.map((x) =>
                    x.id === d.assistantId
                      ? {
                          ...x,
                          parentId: d.userId,
                          role: "assistant",
                          text: "",
                        }
                      : x,
                  );
                } else {
                  next = [
                    ...next,
                    {
                      id: d.assistantId,
                      parentId: d.userId,
                      role: "assistant",
                      text: "",
                    },
                  ];
                }
                return next;
              });
            } else {
              setMessages((m) => {
                if (m.some((x) => x.id === d.assistantId)) {
                  return m.map((x) =>
                    x.id === d.assistantId
                      ? { ...x, role: "assistant", text: "" }
                      : x,
                  );
                }
                return [
                  ...m,
                  { id: d.assistantId, role: "assistant", text: "" },
                ];
              });
            }
            markDraftEdited();
            setDraftSyncSignal((n) => n + 1);
          }
          if (event === "delta") {
            setStatus((s) => (s ? "" : s));
            if (
              thinkingStartRef.current &&
              activeAssistantId &&
              !thinkingSecondsMap.current.has(activeAssistantId)
            ) {
              thinkingSecondsMap.current.set(
                activeAssistantId,
                Math.max(
                  1,
                  Math.round((nowMs() - thinkingStartRef.current) / 1000),
                ),
              );
            }
            deltaBufferRef.current += d.text;
            scheduleStreamFlush();
          }
          if (event === "status") {
            if (isCompactionStatus(d.text)) compacted = true;
            const label = isCompactionStatus(d.text)
              ? "Summarizing earlier messages…"
              : d.text;
            setStatus(label);
          }
          if (event === "reasoning") {
            if (!thinkingStartRef.current) {
              thinkingStartRef.current = nowMs();
            }
            if (d.summary) summaryBufferRef.current += d.text;
            else reasoningBufferRef.current += d.text;
            scheduleStreamFlush();
          }
          if (event === "citations") {
            flushStreamBuffers();
            if (Array.isArray(d.citations)) {
              const targetId = activeAssistantId;
              setMessages((m) => {
                const idx = targetId
                  ? m.findIndex((x) => x.id === targetId)
                  : m.length - 1;
                const target = idx >= 0 ? idx : m.length - 1;
                if (target < 0) return m;
                return m.map((x, j) =>
                  j === target ? { ...x, citations: d.citations } : x,
                );
              });
            }
          }
          if (event === "usage") setLiveUsage(d);
          if (event === "error" || event === "done") {
            flushStreamBuffers();
            ended = true;
            setStreamingAssistantId(null);
            clearActiveRun(getSessionStorage(), runOwnerScope, threadId);
          }
          if (event === "error") {
            const message = String(d.error || "Response failed");
            if (activeAssistantId) {
              reportError(message, {
                tag: "regenerate",
                run: () =>
                  void sendRef.current({ regenerateId: activeAssistantId }),
              });
            } else {
              pendingSendRef.current = pending;
              reportError(message, {
                tag: "send",
                run: () => {
                  pendingSendRef.current = pending;
                  void executeSendRef.current(pending);
                },
              });
            }
          }
          if (event === "done") {
            receivedDone = true;
            const secs = thinkingSecondsMap.current.get(d.message.id);
            const completed = d.message as Message;
            setMessages((m) =>
              mergeFinalizedMessage(m, completed, secs),
            );
            if (shouldPollQuizEligibility(completed)) {
              void pollQuizEligibility(threadId, completed.id);
            }
            setLiveReasoning("");
            setLiveSummary("");
            setLiveUsage(null);
            if (localReconcile()) {
              const title = pending.firstTurn
                ? directSendTitle(pending.prompt, pending.quiz)
                : undefined;
              const existingThread = currentRef.current;
              if (existingThread && existingThread.id === threadId) {
                const nextThread = patchThreadAfterDirect(
                  existingThread,
                  completed.id,
                  title,
                );
                currentRef.current = nextThread;
                setCurrent((prev) =>
                  prev && prev.id === threadId
                    ? patchThreadAfterDirect(prev, completed.id, title)
                    : prev,
                );
              }
              setThreads((prev) =>
                prev.map((thread) =>
                  thread.id === threadId
                    ? patchThreadAfterDirect(thread, completed.id, title)
                    : thread,
                ),
              );
              setBranches((prev) =>
                upsertBranches(prev, [
                  {
                    id: completed.id,
                    parentId: completed.parentId ?? activeUserId,
                    role: "assistant",
                    text: String(completed.text ?? "").slice(0, 100),
                  },
                  ...(activeUserId
                    ? [
                        {
                          id: activeUserId,
                          parentId: priorHeadId,
                          role: "user",
                          text: pending.prompt.slice(0, 100),
                        },
                      ]
                    : []),
                ]),
              );
            }
          }
        }
      }
      flushStreamBuffers();
      if (controller.signal.aborted || !mountedRef.current) return;
      if (!ended && activeAssistantId) {
        recoveryAbortRef.current = controller;
        await runRecoveryLoop(threadId, controller, {
          assistantId: activeAssistantId,
          expectedRunId: runRef.current ?? pending.runId,
          inMemoryPayload: runPayload,
          checkImmediatelyOnPoll: true,
        });
        if (recoveryAbortRef.current === controller) {
          recoveryAbortRef.current = null;
        }
        return;
      }
      // Direct sends with a delivered done event reconcile locally. Edit,
      // regenerate, quiz-from/drill, and interrupted streams reload the thread
      // detail so branches, canonical message path, title, and attachments agree.
      if (
        shouldReconcileWithOpen(
          localReconcile(),
          receivedDone,
          activeAssistantId,
        )
      ) {
        const saved = await open(
          threadId,
          false,
          Boolean(activeAssistantId),
        );
        if (controller.signal.aborted || !mountedRef.current) return;
        if (!activeAssistantId) {
          pendingSendRef.current = pending;
          reportError(
            "The response stream ended before starting. Retry to reconnect.",
            {
              tag: "send",
              run: () => {
                pendingSendRef.current = pending;
                void executeSendRef.current(pending);
              },
            },
          );
        } else if (!ended && saved && !saved.some((message) =>
          message.id === activeAssistantId && message.status === "complete"
        )) {
          reportError("The stream ended early. Regenerate to try again.", {
            tag: "regenerate",
            run: () =>
              void sendRef.current({ regenerateId: activeAssistantId }),
          });
        }
      } else if (pending.uploads.length > 0) {
        try {
          const meta = await api<ThreadAttachmentsResponse>(
            "/threads/" + threadId + "/attachments",
            { signal: controller.signal },
          );
          if (Array.isArray(meta.attachments)) {
            const serverAttachments = meta.attachments;
            setAttachments((prev) =>
              mergeAttachments(serverAttachments, prev),
            );
          }
        } catch {
          if (controller.signal.aborted || !mountedRef.current) return;
          /* optimistic attachment state remains usable */
        }
      }
      if (!controller.signal.aborted && mountedRef.current) await refresh();
    } catch (e) {
      if (extractingAttachmentId && mountedRef.current) {
        const failedId = extractingAttachmentId;
        const aborted =
          controller.signal.aborted || (e as Error).name === "AbortError";
        setAttachments((prev) =>
          prev.map((item) =>
            item.id === failedId
              ? { ...item, status: aborted ? "uploaded" : "failed" }
              : item,
          ),
        );
      }
      if (
        !controller.signal.aborted &&
        mountedRef.current &&
        (e as Error).name !== "AbortError"
      ) {
        if (isAuthExpiredError(e)) {
          markSessionExpired((e as Error).message);
        } else if (activeAssistantId) {
          const message = (e as Error).message || "Could not start response";
          reportError(message, {
            tag: "regenerate",
            run: () =>
              void sendRef.current({ regenerateId: activeAssistantId }),
          });
        } else {
          const message = (e as Error).message || "Could not start response";
          pendingSendRef.current = pending;
          reportError(message, {
            tag: "send",
            run: () => {
              pendingSendRef.current = pending;
              void executeSendRef.current(pending);
            },
          });
        }
      }
    } finally {
      if (mountedRef.current) {
        flushStreamBuffers();
      } else if (streamFrameRef.current !== null) {
        cancelAnimationFrame(streamFrameRef.current);
        streamFrameRef.current = null;
      }
      deltaBufferRef.current = "";
      reasoningBufferRef.current = "";
      summaryBufferRef.current = "";
      activeAssistantIdRef.current = "";
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
        setStreamingAssistantId(null);
        setStatus("");
      }
      if (abortRef.current === controller) abortRef.current = null;
      runRef.current = null;
    }
  };
  useEffect(() => {
    executeSendRef.current = executeSend;
  });

  const send = async (extra: Record<string, unknown> = {}) => {
    if (
      busyRef.current ||
      loadingContext ||
      loadingThreadId ||
      (!text.trim() &&
        !files.length &&
        !selectedAttachments.length &&
        !quiz &&
        !extra.regenerateId &&
        !extra.quizFromId &&
        !extra.drillQuizId)
    )
      return;
    if (draftDirtyRef.current) {
      saveDraftFor(draftKey(currentRef.current?.id));
      draftDirtyRef.current = false;
    } else {
      flushPendingDraftPersist();
    }
    const previous = pendingSendRef.current;
    const nextCandidate = {
      prompt: text,
      direct: !extra.regenerateId && !extra.quizFromId && !extra.drillQuizId,
      editing,
      extra: { ...extra },
      studyContext,
      model,
      effort,
      study,
      quiz,
      preferences,
      skillIds: [...skillIds],
      threadSkillIds: [...threadSkillIds],
      sourceIds: [...sourceIds],
      evidenceOnly,
      ocr,
      selectedAttachmentIds: [...selectedAttachments],
      threadId: currentRef.current?.id,
      uploadSignatures: uploadSignatures(files),
    };
    const previousComparable = previous
      ? {
          ...previous,
          uploadSignatures: uploadSignatures(
            previous.uploads.map((upload) => upload.file),
          ),
        }
      : null;
    const reusePrevious = isMatchingPendingSend(previousComparable, nextCandidate);
    const runId = resolveResendRunId(previousComparable, nextCandidate);
    const pending: PendingSend = {
      runId,
      prompt: nextCandidate.prompt,
      direct: nextCandidate.direct,
      startedNew: !currentRef.current,
      firstTurn: currentRef.current
        ? currentRef.current.title === "New chat" &&
          !messages.some((message) => message.role === "user")
        : !studyContext,
      editing: nextCandidate.editing,
      extra: nextCandidate.extra,
      studyContext: nextCandidate.studyContext,
      model: nextCandidate.model,
      effort: nextCandidate.effort,
      study: nextCandidate.study,
      quiz: nextCandidate.quiz,
      preferences: nextCandidate.preferences,
      skillIds: nextCandidate.skillIds,
      threadSkillIds: nextCandidate.threadSkillIds,
      sourceIds: nextCandidate.sourceIds,
      evidenceOnly: nextCandidate.evidenceOnly,
      ocr: nextCandidate.ocr,
      selectedAttachmentIds: nextCandidate.selectedAttachmentIds,
      uploads:
        reusePrevious && previous
          ? previous.uploads
          : files.map((file) => ({ file, attached: false, extracted: false })),
      threadId: nextCandidate.threadId,
    };
    pendingSendRef.current = pending;
    await executeSendRef.current(pending);
  };
  useEffect(() => {
    sendRef.current = send;
  });

  const stop = () => {
    pendingSendRef.current = null;
    flushStreamBuffers();
    const threadId = currentRef.current?.id ?? current?.id;
    const runId =
      runRef.current ??
      currentRef.current?.activeRunId ??
      current?.activeRunId ??
      null;
    const assistantId =
      activeAssistantIdRef.current ||
      findPendingAssistant(messagesRef.current)?.id ||
      "";
    if (threadId) {
      clearActiveRun(getSessionStorage(), runOwnerScope, threadId);
    }
    if (assistantId) {
      setMessages((m) =>
        m.map((x) => {
          if (x.id !== assistantId) return x;
          const finalized = finalizeCitationText(x.text, x.citations);
          return {
            ...x,
            text: finalized.text,
            citations: finalized.citations,
            status: "cancelled",
          };
        }),
      );
    }
    if (
      threadId &&
      currentRef.current?.id === threadId &&
      currentRef.current.activeRunId
    ) {
      const cleared: Thread = { ...currentRef.current, activeRunId: null };
      currentRef.current = cleared;
      setCurrent((prev) =>
        prev && prev.id === threadId ? { ...prev, activeRunId: null } : prev,
      );
    }
    setLiveReasoning("");
    setLiveSummary("");
    setLiveUsage(null);
    abortRecovery();
    abortRef.current?.abort();
    runRef.current = null;
    if (threadId && runId) {
      void fetch(apiBase + "/threads/" + threadId + "/runs/" + runId, {
        method: "DELETE",
        headers: withChatAuthHeaders(),
      })
        .catch(() => {})
        .finally(() => {
          if (mountedRef.current) void refresh();
        });
    } else if (threadId && mountedRef.current) {
      void refresh();
    }
  };

  const togglePin = async (thread: Thread) => {
    try {
      await api("/threads/" + thread.id, {
        ...jsonReq({ pinned: !thread.pinned }),
        method: "PATCH",
      });
      clearErrorFor("pin");
      await refresh();
    } catch (e) {
      reportCaughtError(e, {
        tag: "pin",
        run: () => void togglePin(thread),
      });
    }
  };

  const persistThreadSkills = (threadId: string, nextIds: string[]) => {
    if (currentRef.current?.id === threadId) {
      threadSkillIdsRef.current = nextIds;
      setThreadSkillIds(nextIds);
    }
    void threadSkillSyncRef.current.update(threadId, nextIds, {
      patch: async (id, skillIdsToSave) => {
        const res = await api<{ thread: Thread }>("/threads/" + id, {
          ...jsonReq({ threadSkillIds: skillIdsToSave }),
          method: "PATCH",
        });
        return res.thread;
      },
      onSuccess: (id, updatedThread, isLatest) => {
        if (!mountedRef.current) return;
        const confirmed = updatedThread.threadSkillIds || [];
        setThreads((prev) =>
          prev.map((t) =>
            t.id === id ? { ...t, threadSkillIds: confirmed } : t,
          ),
        );
        if (currentRef.current?.id === id) {
          const merged = {
            ...currentRef.current,
            threadSkillIds: confirmed,
          };
          currentRef.current = merged;
          setCurrent((prev) =>
            prev && prev.id === id
              ? { ...prev, threadSkillIds: confirmed }
              : prev,
          );
          if (isLatest) {
            threadSkillIdsRef.current = confirmed;
            setThreadSkillIds(confirmed);
            clearErrorFor("thread-skills");
          }
        }
      },
      onRollback: (id, confirmed, caught, retryIds) => {
        if (!mountedRef.current) return;
        if (currentRef.current?.id === id) {
          threadSkillIdsRef.current = confirmed;
          setThreadSkillIds(confirmed);
          reportCaughtError(caught, {
            tag: "thread-skills",
            run: () => void persistThreadSkills(id, retryIds),
          });
        }
      },
    });
  };

  const updateThreadSkills = (nextIds: string[]) => {
    const activeThread = currentRef.current;
    if (activeThread) {
      persistThreadSkills(activeThread.id, nextIds);
    } else {
      markDraftEdited();
      threadSkillIdsRef.current = nextIds;
      setThreadSkillIds(nextIds);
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
  const lastReported = useMemo(
    () => messages.findLast((m) => m.usage)?.usage,
    [messages],
  );
  const selectedModel = useMemo(
    () => models.find((item) => item.key === model),
    [models, model],
  );
  const contextLimit = useMemo(
    () => liveUsage?.context ?? selectedModel?.context ?? 1_000_000,
    [liveUsage?.context, selectedModel?.context],
  );
  const consumption =
    liveUsage?.input ??
    (lastReported?.input ?? 0) + (lastReported?.output ?? 0) + draftEstimate;
  const contextPercent = contextLimit ? (consumption / contextLimit) * 100 : 0;

  const canSend = useMemo(
    () =>
      !loadingContext &&
      !loadingThreadId &&
      (Boolean(text.trim()) ||
        files.length > 0 ||
        selectedAttachments.length > 0 ||
        quiz) &&
      Boolean(model) &&
      selectedModel?.status === "verified",
    [
      loadingContext,
      loadingThreadId,
      text,
      files.length,
      selectedAttachments.length,
      quiz,
      model,
      selectedModel,
    ],
  );

  const hasVerifiedModel = useMemo(
    () => models.some((m) => m.status === "verified"),
    [models],
  );
  const mobileOpen = isMobile && mobileHistoryOpen;
  const currentId = current?.id;
  const deskItems = desk.items;
  const deskItemsById = desk.itemsById;
  const deskStatus = desk.status;
  const deskReady = desk.ready;
  const studySyncStatus = classifyStudySyncStatus(deskStatus);
  const showStudySyncBanner = Boolean(tutor) && studySyncStatus.visible;
  const library = useMemo(
    () =>
      tutor && currentId && courseHref
        ? {
            items: deskItems,
            itemsById: deskItemsById,
            status: deskStatus,
            ready: deskReady,
            retryableError: isStudyRetryableError(deskStatus),
            save: (item: Parameters<typeof deskRef.current.save>[0]) =>
              deskRef.current.save(item),
            saveMany: (batch: Parameters<typeof deskRef.current.saveMany>[0]) =>
              deskRef.current.saveMany(batch),
            remove: (id: string) => deskRef.current.remove(id),
            retry: () => deskRef.current.retry(),
            href:
              courseHref + "?view=tutor&thread=" + encodeURIComponent(currentId),
            review: courseHref + "?view=review&section=desk",
          }
        : undefined,
    [tutor, currentId, courseHref, deskItems, deskItemsById, deskStatus, deskReady],
  );

  const messageListActionsRef = useRef<{
    onFollow: (prompt: string) => void;
    onAnswerChange: (questionId: string, choice: number) => void;
    onGradeQuiz: (quizId: string, questionIds: string[]) => Promise<void>;
    onDrillQuiz: (quizId: string) => void;
    onLoadOlder: () => Promise<void>;
    onStarterClick: (prompt: string) => void;
    onEdit: (m: Message) => void;
    onRegenerate: (messageId: string) => void;
    onQuizFrom: (messageId: string) => void;
    onSwitchBranch: (headId: string) => Promise<void>;
    onOpenCheckpoint: (cp: Checkpoint) => void;
  }>({
    onFollow: () => {},
    onAnswerChange: () => {},
    onGradeQuiz: async () => {},
    onDrillQuiz: () => {},
    onLoadOlder: async () => {},
    onStarterClick: () => {},
    onEdit: () => {},
    onRegenerate: () => {},
    onQuizFrom: () => {},
    onSwitchBranch: async () => {},
    onOpenCheckpoint: () => {},
  });
  useIsomorphicLayoutEffect(() => {
    messageListActionsRef.current = {
      onFollow: (prompt) => {
        if (resolveFollowUpAction(text, prompt) === "confirm") {
          setPendingFollowPrompt(prompt);
          return;
        }
        setPendingFollowPrompt(null);
        markDraftEdited();
        const next = applySuggestedPromptDraft(
          { editing, editStash, studyContext },
          prompt,
        );
        setEditing(next.editing);
        setEditStash(next.editStash);
        setStudyContext(next.studyContext);
        setText(next.text);
        setFocusSignal((n) => n + 1);
      },
      onAnswerChange: (questionId, choice) =>
        setAnswers((prev) => {
          const next = { ...prev, [questionId]: choice };
          try {
            const threadId = currentRef.current?.id;
            if (threadId) {
              localStorage.setItem(chatQuizStorageKey(threadId, userId), JSON.stringify(next));
            }
          } catch {}
          return next;
        }),
      onGradeQuiz: async (quizId, questionIds) => {
        const thread = currentRef.current;
        if (!thread) return;
        try {
          await api(
            "/threads/" + thread.id + "/quizzes/" + quizId + "/attempts",
            jsonReq({
              answers: Object.fromEntries(
                questionIds
                  .filter((id) => answers[id] !== undefined)
                  .map((id) => [id, answers[id]]),
              ),
            }),
          );
          clearErrorFor("grade");
          await openRef.current(thread.id, false, true);
        } catch (e) {
          reportCaughtError(e, undefined, "grade");
        }
      },
      onDrillQuiz: (quizId) => void sendRef.current({ drillQuizId: quizId }),
      onLoadOlder: async () => {
        const thread = currentRef.current;
        if (!thread || !messages.length) return;
        const threadId = thread.id;
        try {
          const d = await api<ThreadMessagesResponse>(
            "/threads/" +
              threadId +
              "?before=" +
              encodeURIComponent(messages[0].id),
          );
          const decision = decideOlderMessagesPage({
            requestedThreadId: threadId,
            activeThreadId: currentRef.current?.id,
            incomingCount: d.messages.length,
          });
          if (decision === "ignore") return;
          if (decision === "prepend") {
            setMessages((existing) => [
              ...applyThinkingSeconds(d.messages),
              ...existing,
            ]);
          }
          setOlder(Boolean(d.older));
          clearErrorFor("load-older");
        } catch (e) {
          if (currentRef.current?.id !== threadId) return;
          reportCaughtError(e, undefined, "load-older");
        }
      },
      onStarterClick: (prompt) => {
        if (resolveFollowUpAction(text, prompt) === "confirm") {
          setPendingFollowPrompt(prompt);
          return;
        }
        setPendingFollowPrompt(null);
        markDraftEdited();
        const next = applySuggestedPromptDraft(
          { editing, editStash, studyContext },
          prompt,
        );
        setEditing(next.editing);
        setEditStash(next.editStash);
        setStudyContext(next.studyContext);
        setText(next.text);
        setFocusSignal((n) => n + 1);
      },
      onEdit: (m) => {
        setPendingFollowPrompt(null);
        markDraftEdited();
        const next = beginEditDraft(
          { editing, editStash, text, studyContext },
          m,
        );
        setEditStash(next.editStash);
        setStudyContext(next.studyContext);
        setText(next.text);
        setEditing(next.editing);
        setFocusSignal((n) => n + 1);
      },
      onRegenerate: (messageId) =>
        void sendRef.current({ regenerateId: messageId }),
      onQuizFrom: (messageId) =>
        void sendRef.current({ quizFromId: messageId }),
      onSwitchBranch: async (headId) => {
        const thread = currentRef.current;
        if (!thread) return;
        try {
          await api("/threads/" + thread.id, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ headId }),
          });
          clearErrorFor("branch");
          await openRef.current(thread.id, false, true);
        } catch (e) {
          reportCaughtError(e, undefined, "branch");
        }
      },
      onOpenCheckpoint: (cp) => setSummaryCheckpoint(cp),
    };
  });

  const handleFollow = useCallback(
    (prompt: string) => messageListActionsRef.current.onFollow(prompt),
    [],
  );
  const handleAnswerChange = useCallback(
    (questionId: string, choice: number) =>
      messageListActionsRef.current.onAnswerChange(questionId, choice),
    [],
  );
  const handleGradeQuiz = useCallback(
    (quizId: string, questionIds: string[]) =>
      messageListActionsRef.current.onGradeQuiz(quizId, questionIds),
    [],
  );
  const handleDrillQuiz = useCallback(
    (quizId: string) => messageListActionsRef.current.onDrillQuiz(quizId),
    [],
  );
  const handleLoadOlder = useCallback(
    () => messageListActionsRef.current.onLoadOlder(),
    [],
  );
  const handleStarterClick = useCallback(
    (prompt: string) => messageListActionsRef.current.onStarterClick(prompt),
    [],
  );
  const handleEdit = useCallback(
    (m: Message) => messageListActionsRef.current.onEdit(m),
    [],
  );
  const handleRegenerate = useCallback(
    (messageId: string) =>
      messageListActionsRef.current.onRegenerate(messageId),
    [],
  );
  const handleQuizFrom = useCallback(
    (messageId: string) => messageListActionsRef.current.onQuizFrom(messageId),
    [],
  );
  const handleSwitchBranch = useCallback(
    (headId: string) => messageListActionsRef.current.onSwitchBranch(headId),
    [],
  );
  const handleOpenCheckpoint = useCallback(
    (cp: Checkpoint) => messageListActionsRef.current.onOpenCheckpoint(cp),
    [],
  );

  const deskActionsRef = useRef<{
    onRetryThreads: () => void;
    onCloseSidebar: () => void;
    onSearchChange: (value: string) => void;
    onNewChat: () => void;
    onContinueArchive: (archived: string) => void;
    onOpenThread: (id: string) => void;
    onPinThread: (thread: Thread) => void;
    onSend: () => void;
    onStop: () => void;
    onRetryError: () => void;
    onDismissError: () => void;
    onCancelEdit: () => void;
    onRemoveSkill: (id: string) => void;
    onActivateSkill: (id: string) => void;
    onToggleAttachment: (id: string) => void;
    onSaveRename: (id: string, title: string) => Promise<void>;
    onConfirmDelete: () => Promise<void>;
    onRetrySkills: () => void;
    onToggleSkill: (id: string) => void;
    onToggleThreadSkill: (id: string) => void;
    onSaveSkill: (
      data: { name: string; slug: string; description: string; instructions: string },
      editId?: string,
    ) => Promise<void>;
    onRetrySources: () => void;
    onToggleSource: (id: string) => void;
    onRetryExtraction: (attachment: AttachmentItem) => Promise<void>;
    onProbeModel: (key: string) => Promise<void>;
  }>({
    onRetryThreads: () => {},
    onCloseSidebar: () => {},
    onSearchChange: () => {},
    onNewChat: () => {},
    onContinueArchive: () => {},
    onOpenThread: () => {},
    onPinThread: () => {},
    onSend: () => {},
    onStop: () => {},
    onRetryError: () => {},
    onDismissError: () => {},
    onCancelEdit: () => {},
    onRemoveSkill: () => {},
    onActivateSkill: () => {},
    onToggleAttachment: () => {},
    onSaveRename: async () => {},
    onConfirmDelete: async () => {},
    onRetrySkills: () => {},
    onToggleSkill: () => {},
    onToggleThreadSkill: () => {},
    onSaveSkill: async () => {},
    onRetrySources: () => {},
    onToggleSource: () => {},
    onRetryExtraction: async () => {},
    onProbeModel: async () => {},
  });

  useIsomorphicLayoutEffect(() => {
    deskActionsRef.current = {
      onRetryThreads: () =>
        void loadThreads(searchRef.current, {
          showSearchIndicator: threadsLoadedRef.current,
        }),
      onCloseSidebar: () => {
        if (mobileOpen) {
          setMobileHistoryOpen(false);
        } else setDesktopHistoryCollapsed(true);
      },
      onSearchChange: (value) => {
        if (value === search) return;
        if (value !== "") setSearchingThreads(false);
        setSearch(value);
      },
      onNewChat: () => void create(),
      onContinueArchive: (archived) => void create(archived),
      onOpenThread: (id) => void open(id, true),
      onPinThread: (thread) => void togglePin(thread),
      onSend: () => {
        setPendingFollowPrompt(null);
        void send(editing ? { editId: editing } : {});
      },
      onStop: stop,
      onRetryError: () => {
        const retry = errorState?.retry;
        if (retry) {
          clearErrorFor(retry.tag);
          void retry.run();
        }
      },
      onDismissError: () => clearError(),
      onCancelEdit: () => {
        setPendingFollowPrompt(null);
        markDraftEdited();
        const restored = cancelEditDraft(editStash);
        setEditing(restored.editing);
        setEditStash(restored.editStash);
        setStudyContext(restored.studyContext);
        setText(restored.text);
      },
      onRemoveSkill: (id) => {
        if (skillIds.includes(id)) {
          markDraftEdited();
          setSkillIds((prev) => prev.filter((x) => x !== id));
        }
        if (threadSkillIdsRef.current.includes(id)) {
          updateThreadSkills(
            threadSkillIdsRef.current.filter((x) => x !== id),
          );
        }
      },
      onActivateSkill: (id) => {
        markDraftEdited();
        if (!skillIds.includes(id)) setSkillIds((prev) => [...prev, id]);
      },
      onToggleAttachment: (id) => {
        markDraftEdited();
        toggle(id, selectedAttachments, setSelectedAttachments);
      },
      onSaveRename: async (id, title) => {
        await api("/threads/" + id, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title }),
        });
        if (current?.id === id) await open(id, false, true);
        await refresh();
      },
      onConfirmDelete: async () => {
        if (!confirmDelete) return;
        if (confirmDelete.kind === "thread") {
          const id = confirmDelete.thread.id;
          const wasLoadingTarget = threadLoadTargetRef.current === id;
          if (wasLoadingTarget) {
            invalidateThreadLoad();
          }
          await api("/threads/" + id, { method: "DELETE" });
          if (pendingSendRef.current?.threadId === id) {
            pendingSendRef.current = null;
            clearErrorFor("send");
          }
          clearDraftFor(id);
          clearActiveRun(getSessionStorage(), runOwnerScope, id);
          threadSkillSyncRef.current.clear(id);
          if (wasLoadingTarget) {
            clearErrorFor("open");
          }
          if (currentRef.current?.id === id) {
            abortRecovery();
            clearErrorFor("regenerate", "open", "refresh", "thread-skills");
            currentRef.current = null;
            draftBaselineRef.current = "new";
            setCurrent(null);
            applyDraft(draftsRef.current.get("new"), undefined, "new");
            setMessages([]);
            setBranches([]);
            setCheckpoints([]);
            setAttachments([]);
            setAnswers({});
            setOlder(false);
            setLiveUsage(null);
            setLiveReasoning("");
            setLiveSummary("");
            thinkingStartRef.current = null;
          }
          await refresh();
        } else if (confirmDelete.kind === "skill") {
          const id = confirmDelete.skill.id;
          await api("/skills/" + id, { method: "DELETE" });
          setSkills((await api<SkillsResponse>("/skills")).skills);
          setSkillsState("ready");
          markDraftEdited();
          setSkillIds((prev) => prev.filter((x) => x !== id));
          const remainingThreadSkills = threadSkillIdsRef.current.filter(
            (x) => x !== id,
          );
          threadSkillIdsRef.current = remainingThreadSkills;
          setThreadSkillIds(remainingThreadSkills);
        } else if (confirmDelete.kind === "file" && current) {
          const id = confirmDelete.file.id;
          await api("/threads/" + current.id + "/attachments/" + id, {
            method: "DELETE",
          });
          clearUpload(current.id, id, userId);
          setAttachments((prev) => prev.filter((x) => x.id !== id));
          markDraftEdited();
          setSelectedAttachments((prev) => prev.filter((x) => x !== id));
        }
      },
      onRetrySkills: () => void loadSkills(),
      onToggleSkill: (id) => {
        markDraftEdited();
        toggle(id, skillIds, setSkillIds);
      },
      onToggleThreadSkill: (id) => {
        const prev = threadSkillIdsRef.current;
        const next = prev.includes(id)
          ? prev.filter((x) => x !== id)
          : [...prev, id];
        updateThreadSkills(next);
      },
      onSaveSkill: async (data, editId) => {
        if (editId) {
          await api("/skills/" + editId, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(data),
          });
        } else {
          await api("/skills", jsonReq(data));
        }
        setSkills((await api<SkillsResponse>("/skills")).skills);
        setSkillsState("ready");
      },
      onRetrySources: () => void loadSources(),
      onToggleSource: (id) => {
        markDraftEdited();
        toggle(id, sourceIds, setSourceIds);
      },
      onRetryExtraction: async (a) => {
        if (!current || busyRef.current) return;
        busyRef.current = true;
        const threadId = current.id;
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          setBusy(true);
          setStatus("Reading " + a.name + "…");
          const response = await fetch(
            apiBase + "/threads/" + threadId + "/attachments/" + a.id,
            {
              signal: controller.signal,
              headers: withChatAuthHeaders(),
            },
          );
          if (!response.ok) {
            throw await chatErrorFromResponse(
              response,
              "Could not retrieve attachment",
            );
          }
          const blob = await response.blob();
          controller.signal.throwIfAborted();
          const { uploadExtraction } = await import("./extract");
          controller.signal.throwIfAborted();
          await uploadExtraction(
            threadId,
            a.id,
            new File([blob], a.name, { type: a.mimeType }),
            apiBase,
            {
              ocr,
              progress: setStatus,
              signal: controller.signal,
              headers: chatAuthHeaders,
            },
          );
          controller.signal.throwIfAborted();
          indexAttachmentInBackground(threadId, a.id, controller.signal);
          const opened = await open(threadId, false, true);
          if (opened !== undefined) clearErrorFor("extract", "open");
        } catch (e) {
          if (
            !controller.signal.aborted &&
            mountedRef.current &&
            (e as Error).name !== "AbortError"
          ) {
            setAttachments((prev) =>
              prev.map((item) =>
                item.id === a.id ? { ...item, status: "failed" } : item,
              ),
            );
            reportCaughtError(e, undefined, "extract");
          }
        } finally {
          busyRef.current = false;
          if (abortRef.current === controller) abortRef.current = null;
          if (mountedRef.current) {
            setBusy(false);
            setStatus("");
          }
        }
      },
      onProbeModel: async (key) => {
        setProbingKey(key);
        clearErrorFor("probe");
        try {
          await api("/models/probe", jsonReq({ key }));
          await loadModels(key === "embeddings" ? undefined : key);
        } catch (e) {
          reportCaughtError(e, undefined, "probe");
        } finally {
          setProbingKey(null);
        }
      },
    };
  });

  const handleRetryThreads = useCallback(
    () => deskActionsRef.current.onRetryThreads(),
    [],
  );
  const handleCloseSidebar = useCallback(
    () => deskActionsRef.current.onCloseSidebar(),
    [],
  );
  const handleSearchChange = useCallback(
    (value: string) => deskActionsRef.current.onSearchChange(value),
    [],
  );
  const handleNewChat = useCallback(
    () => deskActionsRef.current.onNewChat(),
    [],
  );
  const handleContinueArchive = useCallback(
    (archived: string) => deskActionsRef.current.onContinueArchive(archived),
    [],
  );
  const handleOpenThread = useCallback(
    (id: string) => deskActionsRef.current.onOpenThread(id),
    [],
  );
  const handlePinThread = useCallback(
    (thread: Thread) => deskActionsRef.current.onPinThread(thread),
    [],
  );
  const handleRequestRename = useCallback(
    (t: Thread) => setRenameTarget(t),
    [],
  );
  const handleRequestDeleteThread = useCallback(
    (t: Thread) => setConfirmDelete({ kind: "thread", thread: t }),
    [],
  );
  const handleOpenModelStatus = useCallback(
    () => setModelStatusOpen(true),
    [],
  );
  const handleSetPreferences = useCallback((value: Preferences) => {
    setPreferences(value);
    markDraftEdited();
  }, []);
  const handleTextChange = useCallback((value: string) => {
    if (!value.trim()) setPendingFollowPrompt(null);
    setText(value);
    markDraftEdited();
  }, []);
  const handleSend = useCallback(() => deskActionsRef.current.onSend(), []);
  const handleStop = useCallback(() => deskActionsRef.current.onStop(), []);
  const handleRetryError = useCallback(
    () => deskActionsRef.current.onRetryError(),
    [],
  );
  const handleDismissError = useCallback(
    () => deskActionsRef.current.onDismissError(),
    [],
  );
  const handleCancelEdit = useCallback(
    () => deskActionsRef.current.onCancelEdit(),
    [],
  );
  const handleSelectModel = useCallback(
    (nextModel: string, nextEffort: string) => {
      setModel(nextModel);
      setEffort(nextEffort);
    },
    [],
  );
  const handleRemoveSkill = useCallback(
    (id: string) => deskActionsRef.current.onRemoveSkill(id),
    [],
  );
  const handleActivateSkill = useCallback(
    (id: string) => deskActionsRef.current.onActivateSkill(id),
    [],
  );
  const handleClearSources = useCallback(() => {
    markDraftEdited();
    setSourceIds([]);
    setEvidenceOnly(false);
  }, []);
  const handleAddFiles = useCallback((incoming: File[]) => {
    if (incoming.length) markDraftEdited();
    setFiles((prev) => [...prev, ...incoming]);
  }, []);
  const handleRemoveFile = useCallback((index: number) => {
    markDraftEdited();
    setFiles((prev) => prev.filter((_, j) => j !== index));
  }, []);
  const handleToggleAttachment = useCallback(
    (id: string) => deskActionsRef.current.onToggleAttachment(id),
    [],
  );
  const handleOpenSkills = useCallback(() => setSkillsOpen(true), []);
  const handleOpenSources = useCallback(() => setSourcesOpen(true), []);
  const handleOpenFiles = useCallback(() => setFilesOpen(true), []);
  const handleCloseRename = useCallback(() => setRenameTarget(null), []);
  const handleSaveRename = useCallback(
    (id: string, title: string) => deskActionsRef.current.onSaveRename(id, title),
    [],
  );
  const handleCloseConfirmDelete = useCallback(() => setConfirmDelete(null), []);
  const handleConfirmDelete = useCallback(
    () => deskActionsRef.current.onConfirmDelete(),
    [],
  );
  const handleCloseSkills = useCallback(() => setSkillsOpen(false), []);
  const handleRetrySkills = useCallback(
    () => deskActionsRef.current.onRetrySkills(),
    [],
  );
  const handleToggleSkill = useCallback(
    (id: string) => deskActionsRef.current.onToggleSkill(id),
    [],
  );
  const handleToggleThreadSkill = useCallback(
    (id: string) => deskActionsRef.current.onToggleThreadSkill(id),
    [],
  );
  const handleSaveSkill = useCallback(
    (
      data: { name: string; slug: string; description: string; instructions: string },
      editId?: string,
    ) => deskActionsRef.current.onSaveSkill(data, editId),
    [],
  );
  const handleDeleteSkill = useCallback(
    (skill: Skill) => setConfirmDelete({ kind: "skill", skill }),
    [],
  );
  const handleCloseSources = useCallback(() => setSourcesOpen(false), []);
  const handleRetrySources = useCallback(
    () => deskActionsRef.current.onRetrySources(),
    [],
  );
  const handleToggleSource = useCallback(
    (id: string) => deskActionsRef.current.onToggleSource(id),
    [],
  );
  const handleSetSourceIds = useCallback((nextIds: string[]) => {
    markDraftEdited();
    setSourceIds(nextIds);
  }, []);
  const handleToggleEvidenceOnly = useCallback(() => {
    markDraftEdited();
    setEvidenceOnly((e) => !e);
  }, []);
  const handleCloseFiles = useCallback(() => setFilesOpen(false), []);
  const handleRetryExtraction = useCallback(
    (attachment: AttachmentItem) =>
      deskActionsRef.current.onRetryExtraction(attachment),
    [],
  );
  const handleDeleteAttachment = useCallback(
    (file: AttachmentItem) => setConfirmDelete({ kind: "file", file }),
    [],
  );
  const handleCloseSummary = useCallback(() => setSummaryCheckpoint(null), []);
  const handleCloseModelStatus = useCallback(() => setModelStatusOpen(false), []);
  const handleProbeModel = useCallback(
    (key: string) => deskActionsRef.current.onProbeModel(key),
    [],
  );
  const showTopbar = !embedded || isMobile || desktopHistoryCollapsed || Boolean(current);
  const ShellTag = embedded ? "div" : "main";
  const signInReturnTo = chatSignInReturnTo({
    returnTo,
    courseHref,
    currentThreadId: current?.id,
    initialThreadId,
  });
  const signInHref = accountSignInPath(signInReturnTo);
  const sidebarFooter = useMemo(() => {
    if (tutor) {
      return (
        <>
          {reviewHref && (
            <a className="chat-status-btn" href={reviewHref}>
              Return to practice session
            </a>
          )}
          <TutorArchive
            course={tutor.id}
            signedIn={tutor.signedIn}
            onContinue={handleContinueArchive}
          />
          {(!tutor.signedIn || sessionExpired) && (
            <a className="chat-status-btn" href={signInHref} target="_top">
              Sign in to sync chats
            </a>
          )}
        </>
      );
    }
    if (sessionExpired) {
      return (
        <a className="chat-status-btn" href={signInHref} target="_top">
          Sign in to continue
        </a>
      );
    }
    return null;
  }, [tutor, reviewHref, handleContinueArchive, sessionExpired, signInHref]);

  return (
    <ShellTag
      className={
        "chat-shell" +
        (embedded ? " is-embedded" : "") +
        (desktopHistoryCollapsed ? " is-sidebar-collapsed" : "") +
        (mobileOpen ? " is-mobile-sidebar-open" : "")
      }
      id={embedded ? undefined : "main-content"}
    >
      <ChatSidebar
        embedded={embedded}
        busy={busy}
        threadsStatus={threadsStatus}
        threadsError={threadsError}
        searchingThreads={searchingThreads}
        onRetryThreads={handleRetryThreads}
        loadingThreadId={loadingThreadId}
        backHref={courseHref}
        open={!desktopHistoryCollapsed || mobileOpen}
        mobileOpen={mobileOpen}
        returnFocusRef={mobileHistoryButton}
        onClose={handleCloseSidebar}
        threads={threads}
        currentId={current?.id}
        search={search}
        onSearchChange={handleSearchChange}
        onNewChat={handleNewChat}
        onOpenThread={handleOpenThread}
        onPin={handlePinThread}
        onRequestRename={handleRequestRename}
        onRequestDelete={handleRequestDeleteThread}
        owner={owner}
        models={models}
        onOpenModelStatus={handleOpenModelStatus}
      >
        {sidebarFooter}
      </ChatSidebar>

      <section className="chat-main" inert={mobileOpen}>
        {showTopbar && (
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
              {tutor && !embedded && <a href={courseHref} className="chat-course-link" title={tutor.title}>{tutor.title}</a>}
              {!embedded ? (
                <h1 className="chat-topbar-title">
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
                    tutor ? "Tutor" : "Study chat"
                  )}
                </h1>
              ) : (
                current && (
                  <h2 className="chat-topbar-title">
                    <button
                      type="button"
                      className="chat-title-btn"
                      title="Rename chat"
                      onClick={() => setRenameTarget(current)}
                    >
                      <span>{current.title || "New chat"}</span>
                    </button>
                  </h2>
                )
              )}
            </div>

            <div className="chat-topbar-right">
              {!embedded && <AppearanceControl />}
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
        )}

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
          hasActiveRun={Boolean(current?.activeRunId)}
          streamingMessageId={streamingAssistantId}
          loadingThread={Boolean(loadingThreadId)}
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
        />

        {loadingContext && <div className="chat-study-context" role="status">Loading study session…</div>}
        {studyContext && (
          <ScrollRegion
            className="chat-study-context"
            role="region"
            aria-label="Study context"
          >
            <details>
              <summary>{studyContext.label}</summary>
              <div>{studyContext.context}</div>
            </details>
            <button className="chat-icon-btn" type="button" aria-label="Remove study context" disabled={busy}
              onClick={() => {
                markDraftEdited();
                setStudyContext(undefined);
              }}><X size={16} aria-hidden="true" /></button>
          </ScrollRegion>
        )}
        {showStudySyncBanner && (
          <div
            className={
              "chat-study-sync-banner" +
              (studySyncStatus.tone === "caution"
                ? " is-caution"
                : studySyncStatus.tone === "error"
                  ? " is-error"
                  : "")
            }
            role="status"
          >
            <span className="chat-study-sync-text">{deskStatus}</span>
            {studySyncStatus.retryable && (
              <button
                type="button"
                className="chat-btn-secondary chat-study-sync-retry"
                onClick={desk.retry}
              >
                Retry sync
              </button>
            )}
          </div>
        )}
        {pendingFollowPrompt && text.trim() && (
          <div className="chat-follow-confirm" role="status">
            <span className="chat-follow-confirm-text">
              {editing ? (
                <>
                  Stop editing this message and use &ldquo;{pendingFollowPrompt}
                  &rdquo;?
                </>
              ) : (
                <>
                  Replace your unsent draft with &ldquo;{pendingFollowPrompt}
                  &rdquo;?
                </>
              )}
            </span>
            <div className="chat-follow-confirm-actions">
              <button
                type="button"
                className="chat-btn-primary"
                onClick={() => {
                  const nextPrompt = pendingFollowPrompt;
                  setPendingFollowPrompt(null);
                  markDraftEdited();
                  const next = applySuggestedPromptDraft(
                    { editing, editStash, studyContext },
                    nextPrompt,
                  );
                  setEditing(next.editing);
                  setEditStash(next.editStash);
                  setStudyContext(next.studyContext);
                  setText(next.text);
                  setFocusSignal((n) => n + 1);
                }}
              >
                Replace draft
              </button>
              <button
                type="button"
                className="chat-btn-secondary"
                onClick={() => {
                  setPendingFollowPrompt(null);
                  setFocusSignal((n) => n + 1);
                }}
              >
                Keep editing
              </button>
            </div>
          </div>
        )}
        <StudyOptions
          value={preferences}
          set={handleSetPreferences}
          busy={busy}
          ocr={ocr}
          setOcr={setOcr}
        />
        <ChatComposer
          owner={owner}
          courseTitle={tutor?.title}
          text={text}
          onTextChange={handleTextChange}
          onSend={handleSend}
          onStop={handleStop}
          busy={busy}
          status={status}
          error={error}
          retryAvailable={Boolean(errorState?.retry)}
          signInHref={errorState?.authExpired ? signInHref : undefined}
          onRetryError={handleRetryError}
          onDismissError={handleDismissError}
          canSend={canSend}
          editing={Boolean(editing)}
          onCancelEdit={handleCancelEdit}
          models={models}
          loadingModels={loadingModels}
          model={model}
          effort={effort}
          onSelectModel={handleSelectModel}
          skills={skills}
          skillIds={skillIds}
          threadSkillIds={threadSkillIds}
          onRemoveSkill={handleRemoveSkill}
          onActivateSkill={handleActivateSkill}
          sourceIds={sourceIds}
          evidenceOnly={evidenceOnly}
          onClearSources={handleClearSources}
          files={files}
          onAddFiles={handleAddFiles}
          onRemoveFile={handleRemoveFile}
          attachments={attachments}
          selectedAttachments={selectedAttachments}
          onToggleAttachment={handleToggleAttachment}
          onOpenSkills={handleOpenSkills}
          onOpenSources={handleOpenSources}
          onOpenFiles={handleOpenFiles}
          contextPercent={contextPercent}
          hasCompacted={checkpoints.length > 0}
          focusSignal={focusSignal}
        />
      </section>

      <RenameThreadDialog
        thread={renameTarget}
        onClose={handleCloseRename}
        onSave={handleSaveRename}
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
        onClose={handleCloseConfirmDelete}
        onConfirm={handleConfirmDelete}
      />

      <SkillsDialog
        open={skillsOpen}
        onClose={handleCloseSkills}
        skills={skills}
        status={skillsStatus}
        error={skillsError}
        onRetry={handleRetrySkills}
        skillIds={skillIds}
        threadSkillIds={threadSkillIds}
        onToggleSkill={handleToggleSkill}
        onToggleThreadSkill={handleToggleThreadSkill}
        onSaveSkill={handleSaveSkill}
        onDeleteSkill={handleDeleteSkill}
      />

      <SourcesDialog
        courseTitle={tutor?.title}
        open={sourcesOpen}
        onClose={handleCloseSources}
        sources={sources}
        status={sourcesStatus}
        error={sourcesError}
        onRetry={handleRetrySources}
        sourceIds={sourceIds}
        evidenceOnly={evidenceOnly}
        onToggleSource={handleToggleSource}
        onSetSourceIds={handleSetSourceIds}
        onToggleEvidenceOnly={handleToggleEvidenceOnly}
        onClear={handleClearSources}
      />

      <FilesDialog
        open={filesOpen}
        onClose={handleCloseFiles}
        attachments={attachments}
        selectedAttachments={selectedAttachments}
        busy={busy}
        error={
          errorState &&
          (errorState.authExpired ||
            errorState.tag === "extract" ||
            errorState.tag === "open")
            ? errorState.message
            : ""
        }
        signInHref={errorState?.authExpired ? signInHref : undefined}
        onDismissError={handleDismissError}
        onToggleAttachment={handleToggleAttachment}
        onRetryExtraction={handleRetryExtraction}
        onDeleteAttachment={handleDeleteAttachment}
      />

      <SummaryDialog
        checkpoint={summaryCheckpoint}
        onClose={handleCloseSummary}
      />

      {owner && (
        <ModelStatusDialog
          open={modelStatusOpen}
          onClose={handleCloseModelStatus}
          models={models}
          embedding={embeddingInfo}
          probingKey={probingKey}
          error={
            errorState &&
            (errorState.authExpired ||
              errorState.tag === "probe" ||
              errorState.tag === "models" ||
              errorState.tag === "initial-models")
              ? errorState.message
              : ""
          }
          signInHref={errorState?.authExpired ? signInHref : undefined}
          onDismissError={handleDismissError}
          onProbe={handleProbeModel}
        />
      )}
    </ShellTag>
  );
}
