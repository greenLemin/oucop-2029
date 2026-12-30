import { Profiler, act, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExamClock,
  ExamNavigator,
  Feedback,
  QuestionStem,
  SCRATCHPAD_DEBOUNCE_MS,
  ScratchpadPanel,
  classifyQuestionStatus,
  readScratchpadStorage,
  resultGroups,
  type QuestionCompletionStatus,
} from "@/components/finals/Exam";
import ExamCalculator from "@/components/finals/ExamCalculator";
import { LabValuesDrawer } from "@/components/finals/LabValuesDrawer";
import { writtenValues } from "@/lib/finals/answers";
import type { Answer, Attempt } from "@/lib/finals/types";

type MemoComponentMetadata = {
  $$typeof: symbol;
  type: { name?: string };
  compare: unknown;
};

function buildAttemptFixture(count: number, submitted: boolean): Attempt {
  const questions: Attempt["questions"] = [];
  const answers: Attempt["answers"] = {};
  const flags: string[] = [];
  const feedback: Attempt["feedback"] = {};
  for (let i = 0; i < count; i += 1) {
    const id = `q-${String(i + 1).padStart(3, "0")}`;
    questions.push({
      id,
      number: i + 1,
      stem: `Patient case ${i + 1}\nDrug  |  Half-life\nVancomycin  |  6 h\nGentamicin  |  2 h`,
      options: ["Option A", "Option B", "Option C", "Option D"],
    });
    if (i % 5 !== 0) {
      answers[id] = i % 2 === 0 ? "A" : "B";
    }
    if (i % 4 === 0) {
      flags.push(id);
    }
    if (submitted) {
      const answered = Boolean(answers[id]);
      feedback[id] = {
        id,
        response: answers[id] ?? "",
        correct: answered && i % 3 !== 0,
        answer: "A",
        rationale: "Explanation",
        objectiveIds: [`LO-${(i % 10) + 1}`],
        sources: [],
      };
    }
  }
  const baseServerTime = 1_700_000_000_000;
  return {
    id: "bench-attempt-100",
    version: null,
    kind: "ai",
    customExamId: "custom-100",
    title: "100-question timed benchmark",
    mode: "exam",
    createdAt: baseServerTime - 60_000,
    updatedAt: baseServerTime,
    deadline: baseServerTime + 600_000,
    submittedAt: submitted ? baseServerTime : null,
    serverTime: baseServerTime,
    revision: 1,
    answers,
    flags,
    cursor: 0,
    questions,
    feedback,
    total: count,
    answered: Object.keys(answers).length,
    score: submitted ? Object.values(feedback).filter((f) => f.correct).length : null,
    objectives: [],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Exam memoization and timer isolation", () => {
  it("exports ExamClock, QuestionStem, ScratchpadPanel, ExamNavigator, Feedback, ExamCalculator, and LabValuesDrawer as React.memo wrappers", () => {
    const REACT_MEMO = Symbol.for("react.memo");
    for (const [name, component] of [
      ["ExamClock", ExamClock as unknown as MemoComponentMetadata],
      ["QuestionStem", QuestionStem as unknown as MemoComponentMetadata],
      ["ScratchpadPanel", ScratchpadPanel as unknown as MemoComponentMetadata],
      ["ExamNavigator", ExamNavigator as unknown as MemoComponentMetadata],
      ["Feedback", Feedback as unknown as MemoComponentMetadata],
      ["ExamCalculator", ExamCalculator as unknown as MemoComponentMetadata],
      ["LabValuesDrawer", LabValuesDrawer as unknown as MemoComponentMetadata],
    ] as const) {
      expect(component.$$typeof, `${name} must be React.memo`).toBe(REACT_MEMO);
      expect(component.compare, `${name} must use shallow comparison`).toBeNull();
      expect(component.type.name, `${name} must wrap its named implementation`).toBe(name);
    }
    expect(SCRATCHPAD_DEBOUNCE_MS).toBe(300);
  });

  it("computes single-pass resultGroups equivalently to multi-filter reference", () => {
    const submittedAttempt = buildAttemptFixture(100, true);
    const hasResp = (ans: Attempt["answers"][string] | undefined) =>
      typeof ans === "string"
        ? Boolean(ans.trim())
        : Boolean(ans && Object.values(ans).some((v) => v.trim()));

    const all = submittedAttempt.questions;
    const missed = all.filter((q) => submittedAttempt.feedback[q.id]?.correct === false);
    const expected = {
      all,
      missed,
      flagged: all.filter((q) => submittedAttempt.flags.includes(q.id)),
      correct: all.filter((q) => submittedAttempt.feedback[q.id]?.correct),
      incorrect: missed.filter((q) => hasResp(submittedAttempt.answers[q.id])),
      unanswered: all.filter((q) => !hasResp(submittedAttempt.answers[q.id])),
    };

    const actual = resultGroups(submittedAttempt, new Set(submittedAttempt.flags));
    expect(actual).toEqual(expected);
  });

  it("isolates 250ms timer ticks inside ExamClock without re-rendering the parent Exam tree", () => {
    vi.useFakeTimers();
    const activeAttempt = buildAttemptFixture(100, false);
    const received = performance.now();
    const serverClock = { time: activeAttempt.serverTime, received };
    const deadline = activeAttempt.serverTime + 302_000; // 5:02 -> crosses 5:00 into urgent

    let trackingTicks = false;
    let parentTickRenders = 0;
    let clockTickRenders = 0;
    let expireCalls = 0;

    function IsolatedTimedExam({
      attempt,
      clock,
      examDeadline,
      onExpire,
    }: {
      attempt: Attempt;
      clock: { time: number; received: number };
      examDeadline: number;
      onExpire: () => void;
    }) {
      if (trackingTicks) parentTickRenders += 1;
      const flagSet = useMemo(() => new Set(attempt.flags), [attempt.flags]);
      const questionIndexById = useMemo(() => {
        const map = new Map<string, number>();
        attempt.questions.forEach((q, idx) => map.set(q.id, idx));
        return map;
      }, [attempt.questions]);

      return (
        <div>
          <Profiler
            id="ExamClock"
            onRender={() => {
              if (trackingTicks) clockTickRenders += 1;
            }}
          >
            <ExamClock
              deadline={examDeadline}
              serverClock={clock}
              onExpire={onExpire}
            />
          </Profiler>
          <div className="question-numbers">
            {attempt.questions.map((question) => (
              <button
                key={question.id}
                type="button"
                data-flagged={String(flagSet.has(question.id))}
              >
                {(questionIndexById.get(question.id) ?? -1) + 1}
              </button>
            ))}
          </div>
        </div>
      );
    }

    render(
      <IsolatedTimedExam
        attempt={activeAttempt}
        clock={serverClock}
        examDeadline={deadline}
        onExpire={() => {
          expireCalls += 1;
        }}
      />,
    );

    const timerButton = screen.getByRole("button", { pressed: false });
    expect(timerButton.textContent).toBe("5:02");
    expect(timerButton.className).toBe("timer timer-toggle");
    expect(timerButton.getAttribute("aria-label")).toMatch(
      /does not pause the server clock/i,
    );

    const politeRegion = screen.getByRole("status");
    const assertiveRegion = screen.getByRole("alert");
    expect(politeRegion.getAttribute("aria-live")).toBe("polite");
    expect(politeRegion.getAttribute("aria-atomic")).toBe("true");
    expect(politeRegion.className).toBe("sr-only");
    expect(politeRegion.textContent).toBe("");
    expect(assertiveRegion.getAttribute("aria-live")).toBe("assertive");
    expect(assertiveRegion.getAttribute("aria-atomic")).toBe("true");
    expect(assertiveRegion.className).toBe("sr-only");
    expect(assertiveRegion.textContent).toBe("");

    // Advance 20 x 250ms ticks (5 seconds)
    trackingTicks = true;
    for (let tick = 0; tick < 20; tick += 1) {
      act(() => {
        vi.advanceTimersByTime(250);
      });
    }
    trackingTicks = false;

    expect(parentTickRenders).toBe(0);
    expect(clockTickRenders).toBe(5);
    expect(expireCalls).toBe(0);
    expect(timerButton.textContent).toBe("4:57");
    expect(timerButton.className).toBe("timer timer-toggle urgent");
    expect(screen.getByRole("status")).toBe(politeRegion);
    expect(politeRegion.textContent).toBe("Under 5 minutes remaining.");
    expect(assertiveRegion.textContent).toBe("");

    // Advance to expiration and verify onExpire fires exactly once
    act(() => {
      vi.advanceTimersByTime(297_000);
    });
    expect(expireCalls).toBe(1);
    expect(timerButton.textContent).toBe("0:00");
    expect(screen.getByRole("alert")).toBe(assertiveRegion);
    expect(politeRegion.textContent).toBe("");
    expect(assertiveRegion.textContent).toBe("Time ended.");

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(expireCalls).toBe(1);
    expect(assertiveRegion.textContent).toBe("Time ended.");
  });

  it("toggles timer visibility aria-pressed on user click", async () => {
    const user = userEvent.setup();
    const now = performance.now();
    const serverTime = 1_700_000_000_000;

    render(
      <ExamClock
        deadline={serverTime + 600_000}
        serverClock={{ time: serverTime, received: now }}
        onExpire={() => {}}
      />,
    );

    const toggleButton = screen.getByRole("button", { pressed: false });
    await user.click(toggleButton);
    expect(toggleButton.getAttribute("aria-pressed")).toBe("true");

    await user.click(toggleButton);
    expect(toggleButton.getAttribute("aria-pressed")).toBe("false");
  });

  it("invokes onExpire once immediately when deadline is already reached", () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const serverTime = 1_700_000_000_000;
    let expireCalls = 0;

    render(
      <ExamClock
        deadline={serverTime}
        serverClock={{ time: serverTime, received: performance.now() }}
        onExpire={() => {
          expireCalls += 1;
        }}
      />,
    );

    expect(expireCalls).toBe(1);
    expect(screen.getByRole("button", { pressed: false }).textContent).toBe("0:00");
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.getByRole("alert").textContent).toBe("Time ended.");
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it("skips QuestionStem re-renders when parent state changes with unchanged stem props", async () => {
    const user = userEvent.setup();
    const stemSpy = vi.spyOn(
      QuestionStem as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );
    const noopAdd = () => {};
    const noopRemove = () => {};

    function ParentHarness() {
      const [counter, setCounter] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setCounter((c) => c + 1)}>
            Unrelated update {counter}
          </button>
          <QuestionStem
            questionId="q-001"
            text="Calculate steady-state concentration for vancomycin."
            onAddHighlights={noopAdd}
            onRemoveHighlights={noopRemove}
          />
        </div>
      );
    }

    render(<ParentHarness />);
    expect(stemSpy).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /Unrelated update/ }));
    await user.click(screen.getByRole("button", { name: /Unrelated update/ }));
    expect(stemSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates scratchpad typing, debounces sessionStorage writes, and flushes on blur, pagehide, question switch, clear, and unmount", () => {
    vi.useFakeTimers();
    window.sessionStorage.clear();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    const typingAttempt = buildAttemptFixture(100, false);
    typingAttempt.questions[0] = {
      ...typingAttempt.questions[0]!,
      options: [],
      fields: [
        { id: "dose", label: "Loading dose", unit: "mg" },
        { id: "rate", label: "Infusion rate", unit: "mL/h" },
      ],
    };
    delete typingAttempt.answers["q-001"];

    const navigatorSpy = vi.spyOn(
      ExamNavigator as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );
    const stemSpy = vi.spyOn(
      QuestionStem as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );
    const calculatorSpy = vi.spyOn(
      ExamCalculator as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );
    const labDrawerSpy = vi.spyOn(
      LabValuesDrawer as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );

    let examRenders = 0;
    let tracking = false;
    let latestCommittedNotes: Record<string, string> = {};
    let switchQuestionFn: ((nextIdx: number) => void) | null = null;

    function TypingHarness({ attempt }: { attempt: Attempt }) {
      if (tracking) examRenders += 1;
      const [index, setIndex] = useState(0);
      const [scratchpadNotes, setScratchpadNotes] = useState<Record<string, string>>({});
      const scratchpadNotesRef = useRef<Record<string, string>>({});
      const [activeFilter, setActiveFilter] = useState<
        "all" | "unanswered" | "partial" | "flagged"
      >("all");
      const current = attempt.questions[index]!;

      const questionIndexById = useMemo(() => {
        const map = new Map<string, number>();
        attempt.questions.forEach((q, i) => map.set(q.id, i));
        return map;
      }, [attempt.questions]);
      const flagSet = useMemo(() => new Set(attempt.flags), [attempt.flags]);
      const committedAnswer = useCallback(
        (qid: string): Answer | undefined => attempt.answers[qid],
        [attempt.answers],
      );
      const effectiveFlagged = useCallback(
        (qid: string): boolean => flagSet.has(qid),
        [flagSet],
      );

      useEffect(() => {
        switchQuestionFn = (nextIdx: number) => setIndex(nextIdx);
      }, []);

      const getScratchpadNotes = useCallback(() => scratchpadNotesRef.current, []);
      const commitScratchpadNote = useCallback((qid: string, value: string) => {
        const nextNotes = { ...scratchpadNotesRef.current };
        if (value.trim().length > 0) nextNotes[qid] = value;
        else delete nextNotes[qid];
        scratchpadNotesRef.current = nextNotes;
        latestCommittedNotes = nextNotes;
        setScratchpadNotes((prev) => {
          if (value.length === 0) {
            if (!(qid in prev)) return prev;
            const next = { ...prev };
            delete next[qid];
            return next;
          }
          if (prev[qid] === value) return prev;
          return { ...prev, [qid]: value };
        });
      }, []);

      const noop = useCallback(() => {}, []);

      return (
        <div>
          <ExamNavigator
            submitted={false}
            isExam={true}
            total={attempt.total}
            answered={attempt.answered}
            allCount={attempt.questions.length}
            unansweredCount={20}
            partialCount={0}
            flaggedCount={attempt.flags.length}
            activeFilter={activeFilter}
            navFilterStatus=""
            shown={attempt.questions}
            questionIndexById={questionIndexById}
            feedback={attempt.feedback}
            committedAnswer={committedAnswer}
            draftQuestionId={undefined}
            draftStatus={undefined}
            effectiveFlagged={effectiveFlagged}
            currentIndex={index}
            disabled={false}
            submitDisabled={false}
            onToggleOpen={noop}
            onSelectFilter={setActiveFilter}
            onJump={noop}
            onOpenSubmitDialog={noop}
          />
          <QuestionStem
            questionId={current.id}
            text={current.stem}
            onAddHighlights={noop}
            onRemoveHighlights={noop}
          />
          <ScratchpadPanel
            attemptId={attempt.id}
            questionId={current.id}
            questionNumber={index + 1}
            panelId="test-scratchpad-panel"
            inputId="test-scratchpad-input"
            initialValue={scratchpadNotes[current.id] ?? ""}
            getAllNotes={getScratchpadNotes}
            submitted={false}
            disabled={false}
            onCommit={commitScratchpadNote}
          />
          <ExamCalculator open={true} onClose={noop} />
          <LabValuesDrawer open={true} drawerId="test-lab-drawer" onClose={noop} />
        </div>
      );
    }

    const { unmount } = render(<TypingHarness attempt={typingAttempt} />);
    const textarea = screen.getByRole("textbox", { name: /Scratchpad/i });

    // 40 continuous keystrokes (50ms apart, < 300ms debounce)
    setItemSpy.mockClear();
    navigatorSpy.mockClear();
    stemSpy.mockClear();
    calculatorSpy.mockClear();
    labDrawerSpy.mockClear();
    tracking = true;
    let optText = "";
    for (let i = 0; i < 40; i += 1) {
      optText += String.fromCharCode(97 + (i % 26));
      fireEvent.change(textarea, { target: { value: optText } });
      act(() => {
        vi.advanceTimersByTime(50);
      });
    }

    expect(setItemSpy).toHaveBeenCalledTimes(0);
    expect(examRenders).toBe(0);
    expect(navigatorSpy).toHaveBeenCalledTimes(0);
    expect(stemSpy).toHaveBeenCalledTimes(0);
    expect(calculatorSpy).toHaveBeenCalledTimes(0);
    expect(labDrawerSpy).toHaveBeenCalledTimes(0);

    // Advance 300ms idle -> single debounced write, memoized siblings still 0 renders
    act(() => {
      vi.advanceTimersByTime(SCRATCHPAD_DEBOUNCE_MS);
    });
    tracking = false;

    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readScratchpadStorage(typingAttempt.id)["q-001"]).toBe(optText);
    expect(latestCommittedNotes["q-001"]).toBe(optText);
    expect(navigatorSpy).toHaveBeenCalledTimes(0);
    expect(stemSpy).toHaveBeenCalledTimes(0);
    expect(calculatorSpy).toHaveBeenCalledTimes(0);
    expect(labDrawerSpy).toHaveBeenCalledTimes(0);

    // Blur flush cancels pending debounce timer
    setItemSpy.mockClear();
    fireEvent.change(textarea, { target: { value: `${optText} blur` } });
    expect(setItemSpy).toHaveBeenCalledTimes(0);
    fireEvent.blur(textarea);
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readScratchpadStorage(typingAttempt.id)["q-001"]).toBe(`${optText} blur`);
    act(() => {
      vi.advanceTimersByTime(SCRATCHPAD_DEBOUNCE_MS);
    });
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    // pagehide flush
    setItemSpy.mockClear();
    fireEvent.change(textarea, { target: { value: `${optText} pagehide` } });
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readScratchpadStorage(typingAttempt.id)["q-001"]).toBe(`${optText} pagehide`);

    // Question switch flush
    setItemSpy.mockClear();
    fireEvent.change(textarea, { target: { value: `${optText} switched` } });
    act(() => {
      switchQuestionFn!(1);
    });
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readScratchpadStorage(typingAttempt.id)["q-001"]).toBe(`${optText} switched`);

    // Clear click flush on Q2 preserves Q1
    setItemSpy.mockClear();
    const q2Textarea = screen.getByRole("textbox", { name: /Scratchpad/i });
    fireEvent.change(q2Textarea, { target: { value: "q2 temp note" } });
    const clearBtn = screen.getByRole("button", { name: "Clear" });
    fireEvent.click(clearBtn);
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readScratchpadStorage(typingAttempt.id)["q-002"]).toBeUndefined();
    expect(readScratchpadStorage(typingAttempt.id)["q-001"]).toBe(`${optText} switched`);

    // Unmount flush
    act(() => {
      switchQuestionFn!(0);
    });
    setItemSpy.mockClear();
    const q1Textarea = screen.getByRole("textbox", { name: /Scratchpad/i });
    fireEvent.change(q1Textarea, { target: { value: "unmount flush note" } });
    expect(setItemSpy).toHaveBeenCalledTimes(0);
    unmount();
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readScratchpadStorage(typingAttempt.id)["q-001"]).toBe("unmount flush note");
  });

  it("isolates written-answer typing and keeps O(1) activeMetrics delta equivalent to full scan", () => {
    const typingAttempt = buildAttemptFixture(100, false);
    typingAttempt.questions[0] = {
      ...typingAttempt.questions[0]!,
      options: [],
      fields: [
        { id: "dose", label: "Loading dose", unit: "mg" },
        { id: "rate", label: "Infusion rate", unit: "mL/h" },
      ],
    };
    delete typingAttempt.answers["q-001"];

    const navigatorSpy = vi.spyOn(
      ExamNavigator as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );
    const stemSpy = vi.spyOn(
      QuestionStem as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );
    const calculatorSpy = vi.spyOn(
      ExamCalculator as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );
    const labDrawerSpy = vi.spyOn(
      LabValuesDrawer as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );

    let activeMetricsFullScans = 0;
    let tracking = false;
    let latestMetrics: {
      answeredCount: number;
      unansweredIds: string[];
      partialIds: string[];
    } | null = null;
    let setDraftValuesFn: ((values: Record<string, string> | undefined) => void) | null = null;

    function WrittenTypingHarness({ attempt }: { attempt: Attempt }) {
      const [draft, setDraft] = useState<{ qid: string; values: Record<string, string> }>();
      const [activeFilter, setActiveFilter] = useState<
        "all" | "unanswered" | "partial" | "flagged"
      >("all");
      const current = attempt.questions[0]!;

      const questionIndexById = useMemo(() => {
        const map = new Map<string, number>();
        attempt.questions.forEach((q, i) => map.set(q.id, i));
        return map;
      }, [attempt.questions]);
      const flagSet = useMemo(() => new Set(attempt.flags), [attempt.flags]);
      const committedAnswer = useCallback(
        (qid: string): Answer | undefined => attempt.answers[qid],
        [attempt.answers],
      );
      const effectiveFlagged = useCallback(
        (qid: string): boolean => flagSet.has(qid),
        [flagSet],
      );

      const baseActiveMetrics = useMemo(() => {
        if (tracking) activeMetricsFullScans += 1;
        const unanswered: Attempt["questions"] = [];
        const partiallyAnswered: Attempt["questions"] = [];
        const flagged: Attempt["questions"] = [];
        const statusById = new Map<string, QuestionCompletionStatus>();
        let answeredCount = 0;
        for (const q of attempt.questions) {
          const status = classifyQuestionStatus(q, committedAnswer(q.id));
          statusById.set(q.id, status);
          if (status === "unanswered") unanswered.push(q);
          else if (status === "answered") answeredCount += 1;
          else partiallyAnswered.push(q);
          if (effectiveFlagged(q.id)) flagged.push(q);
        }
        return { unanswered, partiallyAnswered, flagged, answeredCount, statusById };
      }, [attempt.questions, committedAnswer, effectiveFlagged]);

      const draftQid = draft?.qid;
      const draftQuestion =
        draftQid !== undefined
          ? attempt.questions[questionIndexById.get(draftQid) ?? -1]
          : undefined;
      const draftStatus: QuestionCompletionStatus | undefined =
        draft && draftQuestion
          ? classifyQuestionStatus(draftQuestion, writtenValues(draft.values))
          : undefined;

      const activeMetrics = useMemo(() => {
        if (!draftQuestion || !draftStatus) return baseActiveMetrics;
        const baseStatus = baseActiveMetrics.statusById.get(draftQuestion.id);
        if (!baseStatus || baseStatus === draftStatus) return baseActiveMetrics;
        const answeredCount =
          baseActiveMetrics.answeredCount +
          (draftStatus === "answered" ? 1 : 0) -
          (baseStatus === "answered" ? 1 : 0);
        const updateBucket = (
          list: Attempt["questions"],
          targetStatus: QuestionCompletionStatus,
        ): Attempt["questions"] => {
          if (baseStatus === targetStatus) return list.filter((q) => q.id !== draftQuestion.id);
          if (draftStatus === targetStatus) {
            const draftIdx = questionIndexById.get(draftQuestion.id) ?? -1;
            const next = [...list];
            let insertAt = next.length;
            for (let i = 0; i < next.length; i += 1) {
              if ((questionIndexById.get(next[i]!.id) ?? -1) > draftIdx) {
                insertAt = i;
                break;
              }
            }
            next.splice(insertAt, 0, draftQuestion);
            return next;
          }
          return list;
        };
        return {
          unanswered: updateBucket(baseActiveMetrics.unanswered, "unanswered"),
          partiallyAnswered: updateBucket(baseActiveMetrics.partiallyAnswered, "partial"),
          flagged: baseActiveMetrics.flagged,
          answeredCount,
          statusById: baseActiveMetrics.statusById,
        };
      }, [baseActiveMetrics, draftQuestion, draftStatus, questionIndexById]);

      useEffect(() => {
        latestMetrics = {
          answeredCount: activeMetrics.answeredCount,
          unansweredIds: activeMetrics.unanswered.map((q) => q.id),
          partialIds: activeMetrics.partiallyAnswered.map((q) => q.id),
        };
      }, [activeMetrics]);

      useEffect(() => {
        setDraftValuesFn = (values: Record<string, string> | undefined) =>
          setDraft(values ? { qid: attempt.questions[0]!.id, values } : undefined);
      }, [attempt.questions]);

      const noop = useCallback(() => {}, []);
      const written = draft?.qid === current.id ? draft.values : {};

      return (
        <div>
          <ExamNavigator
            submitted={false}
            isExam={true}
            total={attempt.total}
            answered={activeMetrics.answeredCount}
            allCount={attempt.questions.length}
            unansweredCount={activeMetrics.unanswered.length}
            partialCount={activeMetrics.partiallyAnswered.length}
            flaggedCount={activeMetrics.flagged.length}
            activeFilter={activeFilter}
            navFilterStatus=""
            shown={attempt.questions}
            questionIndexById={questionIndexById}
            feedback={attempt.feedback}
            committedAnswer={committedAnswer}
            draftQuestionId={draftQid}
            draftStatus={draftStatus}
            effectiveFlagged={effectiveFlagged}
            currentIndex={0}
            disabled={false}
            submitDisabled={false}
            onToggleOpen={noop}
            onSelectFilter={setActiveFilter}
            onJump={noop}
            onOpenSubmitDialog={noop}
          />
          <QuestionStem
            questionId={current.id}
            text={current.stem}
            onAddHighlights={noop}
            onRemoveHighlights={noop}
          />
          <input
            aria-label="Loading dose"
            value={written.dose ?? ""}
            onChange={(event) =>
              setDraft({ qid: current.id, values: { ...written, dose: event.target.value } })
            }
          />
          <ExamCalculator open={true} onClose={noop} />
          <LabValuesDrawer open={true} drawerId="test-written-lab" onClose={noop} />
        </div>
      );
    }

    render(<WrittenTypingHarness attempt={typingAttempt} />);
    const doseInput = screen.getByLabelText("Loading dose");

    // 40 written-answer keystrokes on 2-field question (keystroke 1: unanswered -> partial; 2..40: partial)
    navigatorSpy.mockClear();
    stemSpy.mockClear();
    calculatorSpy.mockClear();
    labDrawerSpy.mockClear();
    tracking = true;
    let typedValue = "";
    for (let i = 0; i < 40; i += 1) {
      typedValue += String(i % 10);
      fireEvent.change(doseInput, { target: { value: typedValue } });
    }
    tracking = false;

    expect(activeMetricsFullScans).toBe(0);
    expect(navigatorSpy).toHaveBeenCalledTimes(1);
    expect(stemSpy).toHaveBeenCalledTimes(0);
    expect(calculatorSpy).toHaveBeenCalledTimes(0);
    expect(labDrawerSpy).toHaveBeenCalledTimes(0);

    // Verify O(1) activeMetrics delta equivalence across all completion transitions
    const expectedFullScan = (draftValues: Record<string, string> | undefined) => {
      let answeredCount = 0;
      const unansweredIds: string[] = [];
      const partialIds: string[] = [];
      for (const q of typingAttempt.questions) {
        const ans =
          q.id === "q-001" && draftValues ? writtenValues(draftValues) : typingAttempt.answers[q.id];
        const st = classifyQuestionStatus(q, ans);
        if (st === "unanswered") unansweredIds.push(q.id);
        else if (st === "answered") answeredCount += 1;
        else partialIds.push(q.id);
      }
      return { answeredCount, unansweredIds, partialIds };
    };

    for (const draftCase of [
      { dose: "1000", rate: "" }, // partial
      { dose: "1000", rate: "15" }, // answered
      { dose: "", rate: "15" }, // partial
      { dose: "", rate: "" }, // unanswered
      undefined, // cleared
    ]) {
      act(() => {
        setDraftValuesFn!(draftCase);
      });
      expect(latestMetrics).toEqual(expectedFullScan(draftCase));
    }
  });
});
