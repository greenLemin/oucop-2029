import { Profiler, act, useMemo, useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExamClock,
  QuestionStem,
  resultGroups,
} from "@/components/finals/Exam";
import type { Attempt } from "@/lib/finals/types";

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
  it("exports ExamClock and QuestionStem as React.memo wrappers", () => {
    const REACT_MEMO = Symbol.for("react.memo");
    for (const [name, component] of [
      ["ExamClock", ExamClock as unknown as MemoComponentMetadata],
      ["QuestionStem", QuestionStem as unknown as MemoComponentMetadata],
    ] as const) {
      expect(component.$$typeof, `${name} must be React.memo`).toBe(REACT_MEMO);
      expect(component.compare, `${name} must use shallow comparison`).toBeNull();
      expect(component.type.name, `${name} must wrap its named implementation`).toBe(name);
    }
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
});
