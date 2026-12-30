import fs from "node:fs";
import path from "node:path";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignInForm } from "@/components/auth/SignInForm";
import { ChatMarkdown } from "@/components/chat/ChatMarkdown";
import { Bookshelf } from "@/components/finals/Bookshelf";
import CitationDrawer from "@/components/finals/CitationDrawer";
import { ExamBuilderControls } from "@/components/finals/ExamBuilderControls";
import { QuestionStem } from "@/components/finals/Exam";
import { LabValuesDrawer } from "@/components/finals/LabValuesDrawer";
import { Materials, StudyMenu } from "@/components/finals/Materials";
import { MistakeNoteDrawer } from "@/components/finals/MistakeNoteControls";
import { ObjectivesMatrix } from "@/components/finals/ObjectivesMatrix";
import { PremadePicker } from "@/components/finals/PremadePicker";
import { QuickDrillsPanel } from "@/components/finals/QuickDrillsPanel";
import { QuestionReportAdmin } from "@/components/finals/QuestionReportAdmin";
import StudyDesk from "@/components/finals/StudyDesk";
import { NativeModalDialog } from "@/components/ui/native-modal-dialog";
import { ScrollRegion } from "@/components/ui/scroll-region";
import { formatFilterStatusMessage } from "@/components/ui/status-announcer";
import {
  formatCourseViewCookie,
  readCourseViewCookie,
} from "@/lib/finals/course-view";
import {
  EXAM_SHORTCUTS_STORAGE_KEY,
  getDefaultShortcutPreference,
  readShortcutPreference,
  subscribeShortcutPreference,
  writeShortcutPreference,
} from "@/lib/finals/exam-shortcuts";

const root = process.cwd();
const readSource = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ObjectivesMatrix accordion ARIA (WCAG 4.1.2)", () => {
  it("guards aria-controls on collapsed accordions and updates dynamically when toggled", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ObjectivesMatrix
        course="pharmacokinetics"
        canPracticeDrill={true}
        onPractice={() => {}}
        items={[
          {
            id: "obj-1",
            title: "Calculate half-life from elimination rate constant",
            topic: "Clearance & Half-life",
            answered: 4,
            correct: 3,
            drillAvailable: true,
          },
          {
            id: "obj-2",
            title: "Determine loading dose from volume of distribution",
            topic: "Dosing Regimens",
            answered: 0,
            correct: 0,
            drillAvailable: true,
          },
        ]}
      />,
    );

    const triggers = container.querySelectorAll<HTMLButtonElement>("button.topicTrigger");
    expect(triggers).toHaveLength(2);

    const [firstTrigger, secondTrigger] = triggers;
    expect(firstTrigger.getAttribute("aria-expanded")).toBe("true");
    const firstControlsId = firstTrigger.getAttribute("aria-controls");
    expect(firstControlsId).toBeTruthy();
    expect(container.querySelector(`ul#${CSS.escape(firstControlsId!)}`)).not.toBeNull();

    expect(secondTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(secondTrigger.getAttribute("aria-controls")).toBeNull();

    // Expanding the second topic mounts its controlled list and binds aria-controls
    await user.click(secondTrigger);
    expect(secondTrigger.getAttribute("aria-expanded")).toBe("true");
    const secondControlsId = secondTrigger.getAttribute("aria-controls");
    expect(secondControlsId).toBeTruthy();
    expect(container.querySelector(`ul#${CSS.escape(secondControlsId!)}`)).not.toBeNull();

    // Collapsing it again removes the dangling aria-controls IDREF
    await user.click(secondTrigger);
    expect(secondTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(secondTrigger.getAttribute("aria-controls")).toBeNull();
  });
});

describe("StudyDesk disclosures, labels, and live regions (WCAG 2.5.3 / 4.1.2 / 4.1.3)", () => {
  it("toggles aria-expanded and guards aria-controls when revealing a flashcard answer", async () => {
    const user = userEvent.setup();
    render(
      <StudyDesk
        course="pharmacokinetics"
        coverage={[]}
        misses={[]}
        study={{
          items: [
            {
              id: "card-1",
              kind: "card",
              title: "What is first-order elimination?",
              body: "A constant fraction of drug is eliminated per unit time.",
              updatedAt: 1,
            },
          ],
          itemsById: new Map(),
          ready: true,
          retryableError: false,
          status: "",
          save: () => true,
          saveMany: () => true,
          patch: () => true,
          remove: () => true,
          retry: () => {},
          syncRevision: 0,
        }}
      />,
    );

    const revealButton = screen.getByRole("button", { name: "Reveal answer" });
    expect(revealButton.getAttribute("aria-expanded")).toBe("false");
    expect(revealButton.getAttribute("aria-controls")).toBeNull();

    await user.click(revealButton);
    expect(
      await screen.findByText(/A constant fraction of drug is eliminated per unit time\./),
    ).not.toBeNull();
    expect(
      screen.getByRole("group", { name: "Recall grading options" }),
    ).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Reveal answer" })).toBeNull();
  });

  it("pre-mounts polite FilterStatusRegion and labels mistake-note textareas via wrapping <label>", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <StudyDesk
        course="pharmacokinetics"
        coverage={[]}
        misses={[]}
        study={{
          items: [
            {
              id: "mistake:q-1",
              kind: "note",
              title: "Vancomycin trough timing",
              body: "Draw 30 minutes before fourth dose.",
              category: "Calculation",
              updatedAt: 1760000000000,
            },
            {
              id: "mistake:q-2",
              kind: "note",
              title: "Loading dose formula",
              body: "Depends on volume of distribution.",
              category: "Knowledge gap",
              updatedAt: 1760000001000,
            },
          ],
          itemsById: new Map(),
          ready: true,
          retryableError: false,
          status: "",
          syncRevision: 0,
          save: () => true,
          saveMany: () => true,
          patch: () => true,
          remove: () => true,
          retry: () => {},
        }}
      />,
    );

    const mistakeSection = container.querySelector<HTMLElement>(
      '[data-study-desk-section="mistake-notes"]',
    );
    expect(mistakeSection).not.toBeNull();

    const statusRegions = within(mistakeSection!).getAllByRole("status");
    expect(statusRegions).toHaveLength(1);
    expect(statusRegions[0].getAttribute("aria-live")).toBe("polite");
    expect(statusRegions[0].getAttribute("aria-atomic")).toBe("true");
    expect(statusRegions[0].className).toBe("sr-only");
    expect(statusRegions[0].textContent?.trim()).toBe("");

    // Clicking Edit reveals the "My note" textarea without an overriding aria-label
    const editButtons = within(mistakeSection!).getAllByRole("button", { name: /^Edit\b/i });
    expect(editButtons.length).toBeGreaterThan(0);
    await user.click(editButtons[0]);

    const noteTextarea = within(mistakeSection!).getByLabelText("My note");
    expect(noteTextarea.tagName).toBe("TEXTAREA");
    expect(noteTextarea.getAttribute("aria-label")).toBeNull();
  });

  it("labels MistakeNoteDrawer textarea via wrapping <label> without an overriding aria-label", () => {
    render(
      <MistakeNoteDrawer
        questionId="q-1"
        stem="Vancomycin trough timing"
        study={{
          items: [],
          itemsById: new Map(),
          ready: true,
          retryableError: false,
          status: "",
          syncRevision: 0,
          save: () => true,
          saveMany: () => true,
          patch: () => true,
          remove: () => true,
          retry: () => {},
        }}
      />,
    );

    const noteTextarea = screen.getByLabelText("My note");
    expect(noteTextarea.tagName).toBe("TEXTAREA");
    expect(noteTextarea.getAttribute("aria-label")).toBeNull();
  });
});

describe("QuestionReportAdmin inspect toggle (WCAG 4.1.2)", () => {
  it("guards aria-controls until detail panel is mounted after clicking Inspect question", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("view=question-reports")) {
        return new Response(
          JSON.stringify({
            autoPublish: false,
            nextCursor: null,
            totalCount: 1,
            reports: [
              {
                id: "rep-1",
                course: "pharmacokinetics",
                question_id: "q-1",
                category: "wrong-answer",
                note: "Check half-life equation",
                status: "needs_owner",
                detail: null,
                shared: 1,
                hasProposal: false,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("view=question-report&id=rep-1")) {
        return new Response(
          JSON.stringify({
            question: {
              id: "q-1",
              number: 1,
              stem: "Calculate the elimination half-life.",
              options: ["2 h", "4 h", "6 h", "8 h"],
            },
            rationale: "t1/2 = 0.693 / ke",
            answer: "A",
            sources: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    render(<QuestionReportAdmin />);

    const inspectButton = await screen.findByRole("button", { name: "Inspect question" });
    expect(inspectButton.getAttribute("aria-expanded")).toBe("false");
    expect(inspectButton.getAttribute("aria-controls")).toBeNull();

    await user.click(inspectButton);

    const hideButton = await screen.findByRole("button", { name: "Hide question" });
    expect(hideButton.getAttribute("aria-expanded")).toBe("true");
    const detailId = hideButton.getAttribute("aria-controls");
    expect(detailId).toBeTruthy();
    const detailPanel = document.getElementById(detailId!);
    expect(detailPanel).not.toBeNull();
    expect(detailPanel?.textContent).toContain("Calculate the elimination half-life.");

    expect(fetchMock).toHaveBeenCalled();
  });
});

describe("PremadePicker accessible names (WCAG 2.5.3)", () => {
  it("keeps contiguous visible labels inside radio aria-labels without extra spaces or .sr-only", () => {
    const { container } = render(
      <PremadePicker
        course="pharmacokinetics"
        name="version"
        value="V1"
        onSelect={() => {}}
        documents={[]}
        versions={["V1", "V2", "V3", "V6", "V7", "V8"]}
        details={{
          V1: { total: 50, written: 0 },
          V2: { total: 50, written: 0 },
          V3: { total: 50, written: 0 },
          V6: { total: 60, written: 5 },
          V7: { total: 60, written: 5 },
          V8: { total: 60, written: 5 },
        }}
        activity={[
          { id: "a-v2", version: "V2", submittedAt: 1760000000000 },
          { id: "a-v3", version: "V3", submittedAt: null },
          { id: "a-v7", version: "V7", submittedAt: 1760000100000 },
          { id: "a-v8", version: "V8", submittedAt: null },
        ]}
      />,
    );

    const versionCards = container.querySelectorAll<HTMLLabelElement>("label.version-card");
    expect(versionCards).toHaveLength(6);

    const expectedCards = [
      {
        version: "V1",
        visible: "V1",
        ariaLabel: "Practice exam V1 · 50 questions",
        title: "50 questions",
      },
      {
        version: "V2",
        visible: "V2 Done",
        ariaLabel: "Practice exam V2 Done · 50 questions",
        title: "50 questions · Done",
      },
      {
        version: "V3",
        visible: "V3 Saved",
        ariaLabel: "Practice exam V3 Saved · 50 questions",
        title: "50 questions · Saved",
      },
      {
        version: "V6",
        visible: "V1",
        ariaLabel: "Mock exam V1 · 60 questions · 5 written",
        title: "60 questions · 5 written",
      },
      {
        version: "V7",
        visible: "V2 Done",
        ariaLabel: "Mock exam V2 Done · 60 questions · 5 written",
        title: "60 questions · 5 written · Done",
      },
      {
        version: "V8",
        visible: "V3 Saved",
        ariaLabel: "Mock exam V3 Saved · 60 questions · 5 written",
        title: "60 questions · 5 written · Saved",
      },
    ];

    expectedCards.forEach((expected, index) => {
      const card = versionCards[index];
      const radio = within(card).getByRole("radio");
      const ariaLabel = radio.getAttribute("aria-label") ?? "";
      const visibleText = Array.from(card.children)
        .map((child) => child.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      expect(visibleText).toBe(expected.visible);
      expect(ariaLabel).toBe(expected.ariaLabel);
      expect(card.getAttribute("title")).toBe(expected.title);
      expect(ariaLabel).toContain(visibleText);
      expect(ariaLabel).not.toContain("  ");
      expect(card.querySelector(".sr-only")).toBeNull();
    });
  });

  it.each([
    ["Done", 1760000000000],
    ["Saved", null],
  ] as const)("exposes V1 %s status in radio aria-label", (status, submittedAt) => {
    render(
      <PremadePicker
        course="pharmacokinetics"
        name="version"
        value="V1"
        onSelect={() => {}}
        documents={[]}
        versions={["V1"]}
        details={{ V1: { total: 50, written: 0 } }}
        activity={[{ id: "a-v1", version: "V1", submittedAt }]}
      />,
    );

    const radio = screen.getByRole("radio");
    const ariaLabel = radio.getAttribute("aria-label") ?? "";
    expect(ariaLabel).toBe(`Practice exam V1 ${status} · 50 questions`);
    expect(ariaLabel).toContain(`V1 ${status}`);
  });
});

describe("Bookshelf course views, links, and cookies", () => {
  const sampleCourses = [
    {
      id: "pharmacy-practice-iii",
      title: "Pharmacy Practice III",
      code: "PHAR 7214",
      exams: 4,
      documents: 12,
      objectives: 20,
    },
    {
      id: "pharmacokinetics",
      title: "Pharmacokinetics",
      code: "PHAR 7834",
      exams: 3,
      documents: 9,
      objectives: 18,
    },
    {
      id: "pharmaceutical-biotechnology",
      title: "Pharmaceutical Biotechnology",
      exams: 2,
      documents: 8,
      objectives: 15,
    },
  ];
  const sampleReadiness = {
    "pharmacy-practice-iii": { due: 6, latestPercent: 84, latestAttemptId: "att-1" },
    pharmacokinetics: { due: 0, latestPercent: 88, latestAttemptId: "att-2" },
  };

  function expectNoNestedAnchors(rootEl: HTMLElement) {
    const anchors = rootEl.querySelectorAll("a");
    for (const anchor of anchors) {
      expect(anchor.parentElement?.closest("a")).toBeNull();
    }
  }

  it("parses and formats course-view cookies", () => {
    expect(readCourseViewCookie("foo=bar; p2-finals-course-view=list; baz=1")).toBe("list");
    expect(readCourseViewCookie("p2-finals-course-view=books")).toBe("books");
    expect(readCourseViewCookie("p2-finals-course-view=invalid")).toBeNull();
    expect(readCourseViewCookie(null)).toBeNull();
    expect(formatCourseViewCookie("list", true)).toBe(
      "p2-finals-course-view=list; Path=/; Max-Age=31536000; SameSite=Lax; Secure",
    );
    expect(formatCourseViewCookie("books", false)).toBe(
      "p2-finals-course-view=books; Path=/; Max-Age=31536000; SameSite=Lax",
    );
  });

  it("renders covers view with clickable readiness links, reserved rows, and no nested anchors", () => {
    const { container } = render(
      <Bookshelf
        courses={sampleCourses}
        signedIn={true}
        resume={null}
        recent={null}
        readiness={sampleReadiness}
        initialView="books"
      />,
    );

    expect(container.querySelector(".book-shelf")).not.toBeNull();
    expect(container.querySelector("h1")).toBeNull();
    expectNoNestedAnchors(container);

    const hrefs = Array.from(container.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(hrefs).toContain("/courses/pharmacy-practice-iii?view=review");
    expect(hrefs).toContain("/courses/pharmacy-practice-iii?view=review&section=history");
    expect(hrefs).toContain("/courses/pharmacokinetics?view=review&section=history");

    expect(container.querySelectorAll(".book-readiness")).toHaveLength(sampleCourses.length);
    expect(container.textContent).toContain("No reviews due");

    const todayStudyLabel = container.querySelector<HTMLParagraphElement>("p.today-study-label");
    expect(todayStudyLabel?.textContent).toBe("Today's study");
    expect(container.querySelector(".button.primary.today-study-action")).not.toBeNull();
  });

  it("omits empty readiness rows and stray em-dash placeholders on guest SSR when readinessKnown=false", () => {
    const { container } = render(
      <Bookshelf
        courses={sampleCourses}
        signedIn={false}
        resume={null}
        recent={null}
        readiness={{}}
        readinessKnown={false}
        initialView="books"
      />,
    );

    expect(container.querySelectorAll(".book-readiness")).toHaveLength(0);
    expect(container.textContent).not.toContain("—");
  });

  it("renders primary Resume CTA and demotes Today's study CTA when an unfinished attempt exists", () => {
    const { container } = render(
      <Bookshelf
        courses={sampleCourses}
        signedIn={true}
        resume={{
          course: "pharmacy-practice-iii",
          attempt: {
            id: "att-resume",
            version: null,
            kind: "drill",
            title: "Calculation drill",
            mode: "study",
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            deadline: null,
            submittedAt: null,
            score: null,
            answered: 1,
            total: 5,
          },
          serverTime: 1_700_000_000_000,
        }}
        recent={null}
        readiness={sampleReadiness}
        initialView="books"
      />,
    );

    expect(container.querySelector(".button.primary.resume-action")).not.toBeNull();
    expect(container.querySelector(".button.secondary.today-study-action")).not.toBeNull();
  });

  it("renders list view with initialView='list' and no nested anchors", () => {
    const { container } = render(
      <Bookshelf
        courses={sampleCourses}
        signedIn={true}
        resume={null}
        recent={null}
        readiness={sampleReadiness}
        initialView="list"
      />,
    );

    expect(container.querySelector(".book-list")).not.toBeNull();
    expect(container.querySelector(".book-shelf")).toBeNull();
    expectNoNestedAnchors(container);

    const hrefs = Array.from(container.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(hrefs).toContain("/courses/pharmacy-practice-iii?view=review");
    expect(hrefs).toContain("/courses/pharmacy-practice-iii?view=review&section=history");
  });
});

describe("ScrollRegion primitive and scrollable containers (WCAG 2.1.1 / 2.4.7 / 4.1.2)", () => {
  it("renders ScrollRegion as <div> and <pre> with tabIndex=0 and data-scroll-region", () => {
    const { container: divContainer } = render(
      <ScrollRegion role="region" aria-label="Sample pane" className="sample-pane">
        Scrollable content
      </ScrollRegion>,
    );
    const divEl = divContainer.firstElementChild as HTMLElement;
    expect(divEl.tagName).toBe("DIV");
    expect(divEl.getAttribute("tabindex")).toBe("0");
    expect(divEl.getAttribute("role")).toBe("region");
    expect(divEl.getAttribute("aria-label")).toBe("Sample pane");
    expect(divEl.hasAttribute("data-scroll-region")).toBe(true);

    const { container: preContainer } = render(
      <ScrollRegion as="pre" role="group" aria-label="Sample code">
        const x = 1;
      </ScrollRegion>,
    );
    const preEl = preContainer.firstElementChild as HTMLElement;
    expect(preEl.tagName).toBe("PRE");
    expect(preEl.getAttribute("tabindex")).toBe("0");
    expect(preEl.getAttribute("role")).toBe("group");
    expect(preEl.getAttribute("aria-label")).toBe("Sample code");
    expect(preEl.hasAttribute("data-scroll-region")).toBe(true);
  });

  it.each([
    ["app", "app-dialog-body"],
    ["chat", "chat-dialog-body"],
  ] as const)(
    "mounts NativeModalDialog (%s) with labelled keyboard-scrollable body",
    (variant, bodyClass) => {
      const { container } = render(
        <NativeModalDialog
          open={true}
          title="Earlier conversation summary"
          variant={variant}
          onClose={() => {}}
        >
          <p>Long summary text</p>
        </NativeModalDialog>,
      );

      const heading = container.querySelector("h2");
      expect(heading?.id).toBeTruthy();
      const body = container.querySelector<HTMLElement>(`.${bodyClass}`);
      expect(body).not.toBeNull();
      expect(body?.getAttribute("tabindex")).toBe("0");
      expect(body?.getAttribute("role")).toBe("region");
      expect(body?.getAttribute("aria-labelledby")).toBe(heading?.id);
      expect(body?.hasAttribute("data-scroll-region")).toBe(true);
    },
  );

  it("mounts CitationDrawer .stage as a keyboard-scrollable Document viewer region", () => {
    const { container } = render(
      <CitationDrawer
        activeCitation={{
          course: "pharmacokinetics",
          documentId: "pk-lecture-1",
          page: 1,
          label: "Lecture 1 · p. 1",
        }}
        currentPage={1}
        openNonce={1}
        isDesktop={false}
        drawerWidthPct={45}
        onPageChange={() => {}}
        onDrawerWidthChange={() => {}}
        onClose={() => {}}
      />,
    );

    const stage = container.querySelector<HTMLElement>(".stage");
    expect(stage).not.toBeNull();
    expect(stage?.getAttribute("tabindex")).toBe("0");
    expect(stage?.getAttribute("role")).toBe("region");
    expect(stage?.getAttribute("aria-label")).toBe("Document viewer");
    expect(stage?.hasAttribute("data-scroll-region")).toBe(true);
  });

  it("mounts LabValuesDrawer .body as a keyboard-scrollable Lab reference values region", () => {
    const { container } = render(
      <LabValuesDrawer open={true} drawerId="lab-drawer-a11y" onClose={() => {}} />,
    );

    const body = container.querySelector<HTMLElement>(".body");
    expect(body).not.toBeNull();
    expect(body?.getAttribute("tabindex")).toBe("0");
    expect(body?.getAttribute("role")).toBe("region");
    expect(body?.getAttribute("aria-label")).toBe("Lab reference values");
    expect(body?.hasAttribute("data-scroll-region")).toBe(true);
  });

  it("renders ChatMarkdown code blocks and tables inside keyboard-scrollable ScrollRegions", () => {
    const { container } = render(
      <ChatMarkdown
        text={[
          "```ts",
          "const clearance = dose / auc;",
          "```",
          "",
          "| Parameter | Formula | Units |",
          "| --- | --- | --- |",
          "| Clearance | Dose / AUC | L/h |",
        ].join("\n")}
        highlight={false}
        className="chat-markdown"
      />,
    );

    const codePre = container.querySelector<HTMLElement>(".chat-code pre");
    expect(codePre).not.toBeNull();
    expect(codePre?.getAttribute("tabindex")).toBe("0");
    expect(codePre?.getAttribute("role")).toBe("group");
    expect(codePre?.getAttribute("aria-label")).toBeTruthy();
    expect(codePre?.hasAttribute("data-scroll-region")).toBe(true);

    const tableWrap = container.querySelector<HTMLElement>(".chat-markdown-table");
    expect(tableWrap).not.toBeNull();
    expect(tableWrap?.querySelector("table")).not.toBeNull();
    expect(tableWrap?.getAttribute("tabindex")).toBe("0");
    expect(tableWrap?.getAttribute("role")).toBe("group");
    expect(tableWrap?.getAttribute("aria-label")).toBeTruthy();
    expect(tableWrap?.hasAttribute("data-scroll-region")).toBe(true);
  });
});

describe("Polite status live regions (WCAG 4.1.3)", () => {
  it("formats singular, plural, and empty filter status messages", () => {
    expect(
      formatFilterStatusMessage({ count: 1, singular: "PDF", plural: "PDFs" }),
    ).toBe("Showing 1 PDF.");
    expect(
      formatFilterStatusMessage({ count: 4, singular: "PDF", plural: "PDFs" }),
    ).toBe("Showing 4 PDFs.");
    expect(
      formatFilterStatusMessage({
        count: 0,
        singular: "PDF",
        plural: "PDFs",
        emptyMessage: "No matching PDFs.",
      }),
    ).toBe("No matching PDFs.");
    expect(
      formatFilterStatusMessage({
        count: 1,
        totalCount: 1,
        singular: "report",
        plural: "reports",
      }),
    ).toBe("Showing 1 of 1 report.");
    expect(
      formatFilterStatusMessage({
        count: 2,
        totalCount: 5,
        singular: "report",
        plural: "reports",
      }),
    ).toBe("Showing 2 of 5 reports.");
    expect(
      formatFilterStatusMessage({
        count: 0,
        totalCount: 0,
        singular: "report",
        plural: "reports",
        emptyMessage: "No question reports match the current filters.",
      }),
    ).toBe("No question reports match the current filters.");
  });

  it("pre-mounts two empty polite status regions in Materials", () => {
    render(
      <Materials
        course="pharmacokinetics"
        documents={[
          {
            id: "doc-1",
            title: "Vancomycin Dosing Slides",
            group: "Lectures",
            kind: "slide",
            pages: 24,
          },
          {
            id: "doc-2",
            title: "Renal Clearance Handout",
            group: "Handouts",
            kind: "handout",
            pages: 8,
          },
        ]}
      />,
    );

    const statusRegions = screen.getAllByRole("status");
    expect(statusRegions).toHaveLength(2);
    for (const region of statusRegions) {
      expect(region.getAttribute("aria-live")).toBe("polite");
      expect(region.getAttribute("aria-atomic")).toBe("true");
      expect(region.className).toBe("sr-only");
      expect(region.textContent?.trim()).toBe("");
    }
  });

  it("renders StudyMenu native mode anchors with live page sync and Compare mode disabled links + note", () => {
    const studyDocs = [
      {
        id: "doc-1",
        title: "Vancomycin Dosing Slides",
        group: "Vancomycin",
        kind: "slide" as const,
        pages: 24,
      },
      {
        id: "doc-2",
        title: "Renal Clearance Handout",
        group: "Clearance",
        kind: "handout" as const,
        pages: 8,
      },
    ];

    const defaultRender = render(
      <StudyMenu course="pharmacokinetics" doc={studyDocs[0]} documents={studyDocs} />,
    );
    const defaultHrefs = Array.from(
      defaultRender.container.querySelectorAll<HTMLAnchorElement>("a[href]"),
    ).map((anchor) => anchor.getAttribute("href"));
    for (const mode of ["ask", "guide", "quiz", "cards", "teach"]) {
      expect(defaultHrefs).toContain(
        `/courses/pharmacokinetics?view=tutor&document=doc-1&mode=${mode}`,
      );
    }
    expect(defaultRender.container.querySelector('[aria-disabled="true"]')).toBeNull();
    expect(
      within(defaultRender.container).getByRole("button", { name: "Open Tutor" }),
    ).toBeTruthy();
    expect(
      within(defaultRender.container).queryByText("Comparing two PDFs opens Compare mode."),
    ).toBeNull();
    defaultRender.unmount();

    const pagedRender = render(
      <StudyMenu
        course="pharmacokinetics"
        doc={studyDocs[0]}
        documents={studyDocs}
        initialPage="10"
      />,
    );
    const pagedHrefs = Array.from(
      pagedRender.container.querySelectorAll<HTMLAnchorElement>("a[href]"),
    ).map((anchor) => anchor.getAttribute("href"));
    for (const mode of ["ask", "guide", "quiz", "cards", "teach"]) {
      expect(pagedHrefs).toContain(
        `/courses/pharmacokinetics?view=tutor&document=doc-1&mode=${mode}&page=10`,
      );
    }
    pagedRender.unmount();

    const outOfRangeRender = render(
      <StudyMenu
        course="pharmacokinetics"
        doc={studyDocs[0]}
        documents={studyDocs}
        initialPage="999"
      />,
    );
    const outOfRangeHrefs = Array.from(
      outOfRangeRender.container.querySelectorAll<HTMLAnchorElement>("a[href]"),
    ).map((anchor) => anchor.getAttribute("href") ?? "");
    for (const href of outOfRangeHrefs) {
      expect(href).not.toContain("&page=999");
    }
    outOfRangeRender.unmount();

    const compareRender = render(
      <StudyMenu
        course="pharmacokinetics"
        doc={studyDocs[0]}
        documents={studyDocs}
        initialCompare="doc-2"
      />,
    );
    const disabledModeLinks = Array.from(
      compareRender.container.querySelectorAll<HTMLAnchorElement>('a[aria-disabled="true"]'),
    );
    expect(disabledModeLinks).toHaveLength(5);
    for (const link of disabledModeLinks) {
      expect(link.getAttribute("href")).toBeNull();
      expect(link.getAttribute("role")).toBe("link");
    }
    expect(
      within(compareRender.container).getByText("Comparing two PDFs opens Compare mode."),
    ).toBeTruthy();
    expect(
      within(compareRender.container).getByRole("button", { name: "Compare in Tutor" }),
    ).toBeTruthy();

    const materialsCss = readSource("components/finals/Materials.module.css");
    expect(materialsCss).toMatch(
      /\.studyNav\s*:global\(\.app-popover-item\)\s*\{[^}]*min-height:\s*var\(--target-min,\s*2\.75rem\)/,
    );
    expect(materialsCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*\.studyModeDisabled\s*\{[\s\S]*color:\s*GrayText/,
    );
  });

  it("pre-mounts two empty polite status regions in ExamBuilderControls", () => {
    render(
      <ExamBuilderControls
        course="pharmacokinetics"
        objectives={[
          { id: "obj-1", topic: "Clearance", title: "Calculate vancomycin clearance" },
          { id: "obj-2", topic: "Dosing", title: "Determine loading dose" },
        ]}
        documents={[
          {
            id: "doc-1",
            title: "Vancomycin Dosing Slides",
            group: "Lectures",
            kind: "slide",
            pages: 24,
          },
        ]}
        scope="all"
        ids={[]}
        documentIds={[]}
        total={15}
        calculations={3}
        difficulty="mixed"
        limit={50}
        showCalculations={true}
        onScopeChange={() => {}}
        onToggleId={() => {}}
        onToggleDocument={() => {}}
        onClearFilters={() => {}}
        onTotalChange={() => {}}
        onCalculationsChange={() => {}}
        onDifficultyChange={() => {}}
      />,
    );

    const statusRegions = screen.getAllByRole("status");
    expect(statusRegions).toHaveLength(2);
    for (const region of statusRegions) {
      expect(region.getAttribute("aria-live")).toBe("polite");
      expect(region.getAttribute("aria-atomic")).toBe("true");
      expect(region.className).toBe("sr-only");
      expect(region.textContent?.trim()).toBe("");
    }
  });

  it("pre-mounts an empty FilterStatusRegion in LabValuesDrawer and avoids duplicate role='status' on emptyState", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <LabValuesDrawer open={true} drawerId="lab-drawer-status" onClose={() => {}} />,
    );

    const statusRegions = screen.getAllByRole("status");
    expect(statusRegions).toHaveLength(1);
    expect(statusRegions[0].getAttribute("aria-live")).toBe("polite");
    expect(statusRegions[0].getAttribute("aria-atomic")).toBe("true");
    expect(statusRegions[0].className).toBe("sr-only");
    expect(statusRegions[0].textContent?.trim()).toBe("");

    // Switching unit system must not trigger a category filter announcement
    await user.click(screen.getByRole("button", { name: "SI" }));
    expect(statusRegions[0].textContent?.trim()).toBe("");

    // Filtering to a non-matching query renders .emptyState without a duplicate role="status"
    const searchInput = screen.getByRole("textbox", { name: "Search lab values" });
    await user.type(searchInput, "zzzznonexistent");
    const emptyState = container.querySelector<HTMLElement>(".emptyState");
    expect(emptyState).not.toBeNull();
    expect(emptyState?.getAttribute("role")).toBeNull();
    expect(screen.getAllByRole("status")).toHaveLength(1);

    // Guardrail: useFilterStatusAnnouncement stays bound to category and enabled: open
    const labValuesDrawerSource = readSource("components/finals/LabValuesDrawer.tsx");
    expect(labValuesDrawerSource).toMatch(/filterKey:\s*category/);
    expect(labValuesDrawerSource).toMatch(/enabled:\s*open/);
  });

  it("pre-mounts an empty FilterStatusRegion in QuestionReportAdmin and wires async loading/enabled/totalCount", () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () => new Promise<Response>(() => {}),
    );
    render(<QuestionReportAdmin />);

    const statusRegions = screen.getAllByRole("status");
    expect(statusRegions).toHaveLength(1);
    expect(statusRegions[0].getAttribute("aria-live")).toBe("polite");
    expect(statusRegions[0].getAttribute("aria-atomic")).toBe("true");
    expect(statusRegions[0].className).toBe("sr-only");
    expect(statusRegions[0].textContent?.trim()).toBe("");

    const reportAdminSource = readSource("components/finals/QuestionReportAdmin.tsx");
    expect(reportAdminSource).toMatch(
      /useFilterStatusAnnouncement\(\{[\s\S]*totalCount:\s*queue\?\.totalCount[\s\S]*loading:[\s\S]*enabled:\s*!error[\s\S]*\}\)/,
    );
    expect(reportAdminSource).toMatch(
      /<FilterStatusRegion\s+message=\{reportFilterStatus\}\s*\/>/,
    );
  });
});

describe("SignInForm accessibility behavior", () => {
  it("renders error feedback in role='alert' and binds guest return link to guestHref", () => {
    render(
      <SignInForm
        initialMode="signin"
        initialEmail="student@ou.edu"
        initialError="invalid_credentials"
        initialStatus={null}
        initialTokenHash=""
        returnTo="/admin/reports"
        guestHref="/courses/pharmacokinetics"
        guestLabel="Continue as guest"
      />,
    );

    expect(screen.getByRole("alert")).not.toBeNull();
    expect(screen.getByRole("banner")).not.toBeNull();
    expect(screen.getByRole("main")).not.toBeNull();
    expect(readSource("components/auth/SignInForm.tsx")).toMatch(
      /<SiteHeader\s+signedIn=\{null\}\s*\/>/,
    );
    const guestLinks = screen.getAllByRole("link", { name: "Continue as guest" });
    expect(guestLinks.length).toBeGreaterThan(0);
    for (const link of guestLinks) {
      expect(link.getAttribute("href")).toBe("/courses/pharmacokinetics");
    }
  });

  it("uses native aria-pressed toggle buttons in role='group' without tablist roles and transfers focus to the heading on unmounting mode transitions (WCAG 4.1.2 / 2.4.3)", async () => {
    const user = userEvent.setup();

    for (const mode of ["signin", "create", "reset", "recovery"] as const) {
      const { container, unmount } = render(
        <SignInForm
          initialMode={mode}
          initialEmail=""
          initialError={null}
          initialStatus={null}
          initialTokenHash=""
          returnTo="/courses/phar3"
          guestHref="/courses/phar3"
          guestLabel="Continue as guest"
        />,
      );

      expect(
        container.querySelector('[role="tablist"], [role="tab"], [aria-selected]'),
      ).toBeNull();

      const heading = screen.getByRole("heading", { level: 1 });
      expect(heading.getAttribute("tabindex")).toBe("-1");

      if (mode === "signin" || mode === "create") {
        const modeGroup = screen.getByRole("group", { name: "Authentication mode" });
        const toggleButtons = Array.from(
          modeGroup.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
        );
        expect(toggleButtons).toHaveLength(2);
        expect(toggleButtons[0].textContent?.trim()).toBe("Sign in");
        expect(toggleButtons[0].getAttribute("aria-pressed")).toBe(
          mode === "signin" ? "true" : "false",
        );
        expect(toggleButtons[1].textContent?.trim()).toBe("Create account");
        expect(toggleButtons[1].getAttribute("aria-pressed")).toBe(
          mode === "create" ? "true" : "false",
        );
      }

      unmount();
    }

    render(
      <SignInForm
        initialMode="signin"
        initialEmail=""
        initialError={null}
        initialStatus={null}
        initialTokenHash=""
        returnTo="/courses/phar3"
        guestHref="/courses/phar3"
        guestLabel="Continue as guest"
      />,
    );

    await user.click(screen.getByRole("link", { name: "Forgot password?" }));
    const resetHeading = screen.getByRole("heading", { level: 1, name: "Reset password" });
    expect(document.activeElement).toBe(resetHeading);

    await user.click(screen.getByRole("link", { name: "Back to sign in" }));
    const signInHeading = screen.getByRole("heading", { level: 1, name: "Sign in" });
    expect(document.activeElement).toBe(signInHeading);
  });
});

describe("Chat lucide-react decorative icon AST guardrail (WCAG 1.1.1 / F38)", () => {
  type IconViolation = { file: string; line: number; icon: string };

  function getJsxAttribute(
    attributes: ts.JsxAttributes,
    name: string,
  ): ts.JsxAttribute | undefined {
    for (const prop of attributes.properties) {
      if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
        return prop;
      }
    }
    return undefined;
  }

  function getStaticStringValue(attr: ts.JsxAttribute): string | undefined {
    if (!attr.initializer) return undefined;
    if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
    if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
      const expr = attr.initializer.expression;
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        return expr.text;
      }
    }
    return undefined;
  }

  function isAriaHiddenTrue(attributes: ts.JsxAttributes): boolean {
    const attr = getJsxAttribute(attributes, "aria-hidden");
    if (!attr) return false;
    if (!attr.initializer) return true;
    if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text === "true";
    if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
      const expr = attr.initializer.expression;
      if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        return expr.text === "true";
      }
    }
    return false;
  }

  function hasNonEmptyAccessibleLabel(attributes: ts.JsxAttributes): boolean {
    for (const name of ["aria-label", "aria-labelledby"] as const) {
      const attr = getJsxAttribute(attributes, name);
      if (!attr || !attr.initializer) continue;
      if (ts.isStringLiteral(attr.initializer)) {
        if (attr.initializer.text.trim().length > 0) return true;
        continue;
      }
      if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        const expr = attr.initializer.expression;
        if (
          expr.kind === ts.SyntaxKind.UndefinedKeyword ||
          expr.kind === ts.SyntaxKind.NullKeyword ||
          expr.kind === ts.SyntaxKind.FalseKeyword
        ) {
          continue;
        }
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
          if (expr.text.trim().length > 0) return true;
          continue;
        }
        return true;
      }
    }
    return false;
  }

  function hasInformativeIconLabel(attributes: ts.JsxAttributes): boolean {
    const roleAttr = getJsxAttribute(attributes, "role");
    if (!roleAttr || getStaticStringValue(roleAttr) !== "img") return false;
    return hasNonEmptyAccessibleLabel(attributes);
  }

  function findUnhiddenLucideIconsInSource(
    relPath: string,
    sourceText: string,
  ): IconViolation[] {
    const scriptKind = relPath.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
    const sourceFile = ts.createSourceFile(
      relPath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      scriptKind,
    );
    const namedIcons = new Set<string>();
    const namespaceImports = new Set<string>();

    for (const stmt of sourceFile.statements) {
      if (
        !ts.isImportDeclaration(stmt) ||
        !ts.isStringLiteral(stmt.moduleSpecifier) ||
        stmt.moduleSpecifier.text !== "lucide-react"
      ) {
        continue;
      }
      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly || !clause.namedBindings) continue;
      if (ts.isNamedImports(clause.namedBindings)) {
        for (const spec of clause.namedBindings.elements) {
          if (!spec.isTypeOnly) namedIcons.add(spec.name.text);
        }
      } else if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaceImports.add(clause.namedBindings.name.text);
      }
    }

    if (namedIcons.size === 0 && namespaceImports.size === 0) return [];
    const violations: IconViolation[] = [];

    function matchIconName(tagName: ts.JsxTagNameExpression): string | undefined {
      if (ts.isIdentifier(tagName) && namedIcons.has(tagName.text)) return tagName.text;
      if (
        ts.isPropertyAccessExpression(tagName) &&
        ts.isIdentifier(tagName.expression) &&
        namespaceImports.has(tagName.expression.text)
      ) {
        return tagName.getText(sourceFile);
      }
      return undefined;
    }

    function checkElement(
      element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
      hiddenByAncestor: boolean,
    ) {
      const iconName = matchIconName(element.tagName);
      if (!iconName) return;
      if (
        hiddenByAncestor ||
        isAriaHiddenTrue(element.attributes) ||
        hasInformativeIconLabel(element.attributes)
      ) {
        return;
      }
      const { line } = sourceFile.getLineAndCharacterOfPosition(element.getStart(sourceFile));
      violations.push({ file: relPath, line: line + 1, icon: iconName });
    }

    function visit(node: ts.Node, hiddenByAncestor: boolean) {
      if (ts.isJsxSelfClosingElement(node)) {
        checkElement(node, hiddenByAncestor);
        ts.forEachChild(node, (child) => visit(child, hiddenByAncestor));
        return;
      }
      if (ts.isJsxElement(node)) {
        checkElement(node.openingElement, hiddenByAncestor);
        const nextHidden =
          hiddenByAncestor || isAriaHiddenTrue(node.openingElement.attributes);
        ts.forEachChild(node.openingElement, (child) => visit(child, hiddenByAncestor));
        for (const child of node.children) visit(child, nextHidden);
        return;
      }
      ts.forEachChild(node, (child) => visit(child, hiddenByAncestor));
    }

    visit(sourceFile, false);
    return violations;
  }

  function collectJsxFiles(relDir: string): string[] {
    const absDir = path.join(root, relDir);
    const files: string[] = [];
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const childRel = path.posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        files.push(...collectJsxFiles(childRel));
      } else if (
        (entry.name.endsWith(".tsx") || entry.name.endsWith(".jsx")) &&
        !entry.name.endsWith(".test.tsx")
      ) {
        files.push(childRel);
      }
    }
    return files.sort();
  }

  it("flags unhidden lucide-react icons on fixtures and passes across components/chat/", () => {
    const fixtureViolations = findUnhiddenLucideIconsInSource(
      "components/chat/__fixture__.tsx",
      [
        'import { Check, Image as ImageIcon, Pin, X } from "lucide-react";',
        "export function Fixture({ selected }: { selected: boolean }) {",
        "  return (",
        "    <div>",
        '      <X size={16} aria-hidden="true" />',
        '      <span aria-hidden="true">{selected ? <Check size={15} /> : null}</span>',
        '      <Pin size={13} role="img" aria-label="Pinned" />',
        "      <X size={16} />",
        '      <ImageIcon size={14} aria-hidden="false" />',
        "    </div>",
        "  );",
        "}",
      ].join("\n"),
    );
    expect(fixtureViolations).toEqual([
      { file: "components/chat/__fixture__.tsx", line: 8, icon: "X" },
      { file: "components/chat/__fixture__.tsx", line: 9, icon: "ImageIcon" },
    ]);

    const chatViolations = collectJsxFiles("components/chat").flatMap((relPath) =>
      findUnhiddenLucideIconsInSource(relPath, readSource(relPath)),
    );
    expect(chatViolations).toEqual([]);
  });
});

describe("CSS target-size tokens, popover pairing, and page-level structural invariants", () => {
  it("enforces 44px target sizing and inset focus-visible rules in stylesheets", () => {
    const globalsCss = readSource("app/globals.css");
    expect(globalsCss).toMatch(
      /\[data-scroll-region\]:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/,
    );

    const examCss = readSource("components/finals/Exam.module.css");
    expect(examCss).toMatch(
      /\.shortcutToggle\s*\{[\s\S]*?min-height:\s*var\(--target-min,\s*2\.75rem\)/,
    );
    expect(examCss).toMatch(
      /\.shortcutToggle\[aria-pressed="true"\]\s*\{[\s\S]*?background:\s*var\(--accent-tint\)/,
    );

    const chatCss = readSource("components/chat/chat.css");
    expect(chatCss).toMatch(/\.chat-markdown-table\s*\{[^}]*overflow-x:\s*auto;/);
    const tableRuleMatch = /\.chat-markdown table\s*\{([^}]*)\}/.exec(chatCss);
    expect(tableRuleMatch).not.toBeNull();
    expect(tableRuleMatch![1]).not.toMatch(/\bdisplay\s*:\s*block\b/);

    const quizSummaryRule = /\.chat-quiz-rationale\s+summary\s*\{([^}]*)\}/.exec(chatCss);
    expect(quizSummaryRule).not.toBeNull();
    expect(quizSummaryRule![1]).toMatch(/min-height:\s*var\(--target-min,\s*2\.75rem\)/);
    expect(quizSummaryRule![1]).toMatch(/display:\s*flex\b/);
    expect(quizSummaryRule![1]).not.toMatch(/display:\s*inline-flex\b/);

    const archiveSummaryRule = /\.chat-archive-turn\s+summary\s*\{([^}]*)\}/.exec(chatCss);
    expect(archiveSummaryRule).not.toBeNull();
    expect(archiveSummaryRule![1]).toMatch(/min-height:\s*var\(--target-min,\s*2\.75rem\)/);
    expect(archiveSummaryRule![1]).toMatch(/display:\s*inline-flex\b/);

    const signInCss = readSource("components/auth/SignInForm.module.css");
    for (const selector of [
      ".segmentButton",
      ".inlineLink",
      ".input",
      ".submitButton",
      ".guestLink",
    ]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const ruleMatch = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(signInCss);
      expect(ruleMatch, `SignInForm.module.css must define ${selector}`).not.toBeNull();
      expect(ruleMatch![1]).toMatch(/min-height:\s*var\(--target-min\)/);
    }

    expect(signInCss).toMatch(
      /\.segmentButton\[aria-pressed="true"\]\s*\{[^}]*border-color:\s*var\(--control-active-border\)/,
    );
    expect(signInCss).toMatch(/\.heading:focus\s*\{[^}]*outline:\s*none/);
  });

  it("pairs popoverTarget with aria-controls on anchored popover triggers", () => {
    const popoverConsumerFiles = [
      "components/finals/Shell.tsx",
      "components/finals/Materials.tsx",
      "components/finals/Appearance.tsx",
      "components/finals/Bookshelf.tsx",
      "components/finals/SavedExamActions.tsx",
      "components/chat/ComposerPlusMenu.tsx",
      "components/chat/ModelThinkingPicker.tsx",
      "components/chat/ChatComposer.tsx",
    ];

    for (const relPath of popoverConsumerFiles) {
      const source = readSource(relPath);
      const targetMatches = Array.from(source.matchAll(/popoverTarget=\{([^}]+)\}/g));
      expect(targetMatches.length, `${relPath} should declare popoverTarget`).toBeGreaterThan(0);
      for (const match of targetMatches) {
        const idExpr = match[1].trim();
        expect(source).toContain(`aria-controls={${idExpr}}`);
      }
    }
  });

  it("preserves home heading order, GuestMerge flat live regions, and worker signin removal", () => {
    const homePageSource = readSource("app/page.tsx");
    const homeMainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/.exec(homePageSource);
    expect(homeMainMatch).not.toBeNull();
    const homeMainBody = homeMainMatch![1];
    const h1Index = homeMainBody.indexOf('<h1 className="sr-only">Study library</h1>');
    expect(h1Index).toBeGreaterThanOrEqual(0);
    expect(homeMainBody.indexOf("<AuthOutageNotice")).toBeGreaterThan(h1Index);
    expect(homeMainBody.indexOf("<GuestMerge")).toBeGreaterThan(h1Index);
    expect(homeMainBody.indexOf("<Bookshelf")).toBeGreaterThan(h1Index);

    const guestMergeSource = readSource("components/finals/GuestMerge.tsx");
    const importSectionMatch = /<section\b[^>]*className="import-status"[^>]*>([\s\S]*?)<\/section>/.exec(
      guestMergeSource,
    );
    expect(importSectionMatch).not.toBeNull();
    const importSectionOpenTag = importSectionMatch![0].slice(0, importSectionMatch![0].indexOf(">") + 1);
    expect(importSectionOpenTag).not.toMatch(/\baria-live=/);
    const importSectionBody = importSectionMatch![1];

    const alertBannerMatch = /<div\b[^>]*className="import-error-banner"[^>]*>([\s\S]*?)<\/div>\s*\)/.exec(
      importSectionBody,
    );
    expect(alertBannerMatch).not.toBeNull();
    const alertBannerOpenTag = alertBannerMatch![0].slice(0, alertBannerMatch![0].indexOf(">") + 1);
    expect(alertBannerOpenTag).toMatch(/\brole="alert"/);
    expect(alertBannerMatch![1]).not.toMatch(/\b(?:role="(?:status|alert)"|aria-live=)/);
    expect(alertBannerMatch![1]).toMatch(/<p className="import-partial-status">\{status\}<\/p>/);

    const noticeBannerMatch = /<div\b[^>]*className="import-error-banner import-notice-banner"[^>]*>([\s\S]*?)<\/div>\s*\)/.exec(
      importSectionBody,
    );
    expect(noticeBannerMatch).not.toBeNull();
    const noticeBannerOpenTag = noticeBannerMatch![0].slice(0, noticeBannerMatch![0].indexOf(">") + 1);
    expect(noticeBannerOpenTag).toMatch(/\brole="status"/);
    expect(noticeBannerMatch![1]).not.toMatch(/\b(?:role="(?:status|alert)"|aria-live=)/);
    expect(importSectionBody).toMatch(/<p role="status">\{status\}<\/p>/);
    expect(importSectionBody).toMatch(/<p role="status">Syncing \{pending\} guest/);

    const guestAiExamsSource = readSource("components/finals/GuestAIExams.tsx");
    expect(guestAiExamsSource).toContain(
      '<h2 id="guest-ai-list-title">Saved AI exams &amp; drafts</h2>',
    );
    expect(guestAiExamsSource).not.toMatch(/<h3\b[^>]*id="guest-ai-list-title"/);

    const workerSource = readSource("worker/index.ts");
    expect(workerSource).not.toMatch(/function loginForm\(/);
    expect(workerSource).not.toMatch(new RegExp(`#${"782c37"}\\b`, "i"));

    const signInPageSource = readSource("app/signin/page.tsx");
    expect(signInPageSource).toMatch(/safeRelativeReturnPath\(/);
    expect(signInPageSource).toMatch(/guestReturnPath\(/);
  });

  it("enforces QuickDrillsPanel direct-child fieldset legends, pre-mounted polite status regions, and mobile reflow CSS", () => {
    const { container } = render(
      <QuickDrillsPanel
        hasCatalogDrills={true}
        objectives={[
          { id: "obj-1", topic: "Clearance", title: "Calculate vancomycin clearance" },
          { id: "obj-2", topic: "Dosing", title: "Determine loading dose" },
        ]}
        drillableObjectiveIds={["obj-1", "obj-2"]}
        calculationTopics={["Clearance"]}
        drillItems={[
          { objectiveIds: ["obj-1"], answered: false, missed: false, flagged: false },
          { objectiveIds: ["obj-2"], answered: true, missed: true, flagged: true },
        ]}
        drillPoolLoading={false}
        calculationFocus="mixed"
        onCalculationFocusChange={() => {}}
        busy={false}
        onStartQuickDrill={() => {}}
        onStartCalculationDrill={() => {}}
      />,
    );

    const drillFieldsets = Array.from(container.querySelectorAll("fieldset.drill-section"));
    expect(drillFieldsets).toHaveLength(4);
    const legendTexts = drillFieldsets.map((fieldset) => {
      const firstChild = fieldset.firstElementChild;
      expect(firstChild?.tagName).toBe("LEGEND");
      expect(firstChild?.classList.contains("drill-section-label")).toBe(true);
      return firstChild?.textContent?.trim();
    });
    expect(legendTexts).toEqual([
      "Question pool",
      "Topics",
      "Question count",
      "Session mode",
    ]);

    const statusRegions = Array.from(container.querySelectorAll('[role="status"]'));
    expect(statusRegions).toHaveLength(2);
    for (const region of statusRegions) {
      expect(region.getAttribute("aria-live")).toBe("polite");
      expect(region.getAttribute("aria-atomic")).toBe("true");
      expect(region.classList.contains("sr-only")).toBe(true);
      expect(region.textContent).toBe("");
    }

    const globalsCss = readSource("app/globals.css");
    const modeToggleRuleMatch = /\.segmented-control\.drill-mode-toggle\s*\{([^}]*)\}/.exec(
      globalsCss,
    );
    expect(modeToggleRuleMatch).not.toBeNull();
    expect(modeToggleRuleMatch![1]).toMatch(/display:\s*grid\b/);
    expect(modeToggleRuleMatch![1]).toMatch(
      /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    );
    expect(modeToggleRuleMatch![1]).toMatch(/width:\s*100%/);
    expect(modeToggleRuleMatch![1]).toMatch(/min-width:\s*0\b/);

    const modeToggleButtonMatch =
      /\.segmented-control\.drill-mode-toggle\s+button\s*\{([^}]*)\}/.exec(globalsCss);
    expect(modeToggleButtonMatch).not.toBeNull();
    expect(modeToggleButtonMatch![1]).toMatch(/white-space:\s*normal\b/);
    expect(modeToggleButtonMatch![1]).toMatch(/min-height:\s*var\(--target-min\)/);

    expect(globalsCss).toMatch(
      /@media\s*\(max-width:\s*24rem\)\s*\{\s*\.segmented-control\.drill-mode-toggle\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
    );
  });
});

describe("StudyDesk shortcuts toggle, shared store, workspace scoping, and focus transfer (WCAG 2.1.4 / 2.4.3)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.removeItem(EXAM_SHORTCUTS_STORAGE_KEY);
    writeShortcutPreference(true);
  });

  it("persists shortcut preference, notifies subscribers, and falls back in memory when localStorage throws", () => {
    expect(getDefaultShortcutPreference()).toBe(true);
    expect(readShortcutPreference()).toBe(true);

    let notifications = 0;
    const unsubscribe = subscribeShortcutPreference(() => {
      notifications += 1;
    });

    writeShortcutPreference(false);
    expect(window.localStorage.getItem(EXAM_SHORTCUTS_STORAGE_KEY)).toBe("off");
    expect(readShortcutPreference()).toBe(false);
    expect(notifications).toBe(1);

    writeShortcutPreference(true);
    expect(window.localStorage.getItem(EXAM_SHORTCUTS_STORAGE_KEY)).toBeNull();
    expect(readShortcutPreference()).toBe(true);
    expect(notifications).toBe(2);

    // Storage blocked (private browsing): falls back to in-memory preference
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });

    writeShortcutPreference(false);
    expect(readShortcutPreference()).toBe(false);
    writeShortcutPreference(true);
    expect(readShortcutPreference()).toBe(true);

    const beforeUnsubscribe = notifications;
    unsubscribe();
    writeShortcutPreference(false);
    expect(notifications).toBe(beforeUnsubscribe);
  });

  it("renders accessible shortcut toggle, toggles hint/keyshortcuts dynamically, and transfers focus on reveal", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <StudyDesk
        course="pharmacokinetics"
        coverage={[]}
        misses={[]}
        study={{
          items: [
            {
              id: "card-1",
              kind: "card",
              title: "What is first-order elimination?",
              body: "A constant fraction of drug is eliminated per unit time.",
              updatedAt: 1,
            },
          ],
          itemsById: new Map(),
          ready: true,
          retryableError: false,
          status: "",
          save: () => true,
          saveMany: () => true,
          patch: () => true,
          remove: () => true,
          retry: () => {},
          syncRevision: 0,
        }}
      />,
    );

    const toggleButton = container.querySelector<HTMLButtonElement>("button.shortcutToggle");
    expect(toggleButton).not.toBeNull();
    expect(toggleButton!.getAttribute("aria-pressed")).toBe("true");
    expect(toggleButton!.getAttribute("title")).toBeTruthy();
    expect(toggleButton!.textContent?.trim()).toBe("Shortcuts");
    expect(toggleButton!.querySelector("[aria-hidden]")).toBeNull();
    expect(container.textContent).toContain("Space to flip · 1–4 to grade · Z to undo");

    const revealButton = screen.getByRole("button", { name: "Reveal answer" });
    expect(revealButton.getAttribute("aria-keyshortcuts")).toBe("Space");

    // Turning shortcuts off updates aria-pressed, hint text, and removes aria-keyshortcuts
    await user.click(toggleButton!);
    expect(toggleButton!.getAttribute("aria-pressed")).toBe("false");
    expect(container.textContent).toContain("Single-key shortcuts off");
    expect(revealButton.getAttribute("aria-keyshortcuts")).toBeNull();

    // Turning shortcuts back on restores active state
    await user.click(toggleButton!);
    expect(toggleButton!.getAttribute("aria-pressed")).toBe("true");
    expect(revealButton.getAttribute("aria-keyshortcuts")).toBe("Space");

    // Revealing the card renders rating keycaps and transfers focus to the first rating button
    await user.click(revealButton);
    const ratingGroup = await screen.findByRole("group", { name: "Recall grading options" });
    const ratingButtons = within(ratingGroup).getAllByRole("button");
    expect(ratingButtons).toHaveLength(4);
    expect(document.activeElement).toBe(ratingButtons[0]);
    for (const [idx, key] of ["1", "2", "3", "4"].entries()) {
      expect(ratingButtons[idx].getAttribute("aria-keyshortcuts")).toBe(key);
      expect(ratingButtons[idx].querySelector("kbd.ratingKey")?.textContent?.trim()).toBe(key);
    }

    // Disabling shortcuts while revealed hides <kbd> keycaps and clears aria-keyshortcuts
    await user.click(toggleButton!);
    for (const btn of ratingButtons) {
      expect(btn.getAttribute("aria-keyshortcuts")).toBeNull();
      expect(btn.querySelector("kbd.ratingKey")).toBeNull();
    }
  });

  it("retains StudyDesk/Exam shared store, workspace scoping, focus refs, and CSS token guardrails", () => {
    const studyDeskSource = readSource("components/finals/StudyDesk.tsx");
    const examSource = readSource("components/finals/Exam.tsx");
    const studyDeskCssSource = readSource("components/finals/StudyDesk.module.css");

    expect(studyDeskSource).toMatch(
      /useSyncExternalStore\(\s*subscribeShortcutPreference,\s*readShortcutPreference,\s*getDefaultShortcutPreference,?\s*\)/,
    );
    expect(examSource).toMatch(/from\s+["']@\/lib\/finals\/exam-shortcuts["']/);
    expect(examSource).not.toMatch(/function\s+readShortcutPreference\s*\(/);
    expect(studyDeskSource).toMatch(
      /<div\s+ref=\{cardWorkspaceRef\}\s+className=\{styles\.cardWorkspace\}>/,
    );
    expect(studyDeskSource).toMatch(/if\s*\(!shortcutsEnabled\s*\|\|\s*event\.repeat\)\s*return;/);
    expect(studyDeskSource).toMatch(
      /workspace\.contains\(event\.target\)[\s\S]*workspace\.contains\(document\.activeElement\)/,
    );
    expect(studyDeskSource).toMatch(
      /isEditableElement\(event\.target\)\s*\|\|\s*isEditableElement\(document\.activeElement\)/,
    );
    expect(studyDeskSource).toMatch(/event\.target\.closest\(['"]button, a, summary['"]\)/);
    expect(studyDeskSource).toMatch(/aria-keyshortcuts=\{shortcutsEnabled \? 'Space' : undefined\}/);
    expect(studyDeskSource).toMatch(/aria-keyshortcuts=\{shortcutsEnabled \? 'z' : undefined\}/);
    for (const key of ["1", "2", "3", "4"]) {
      expect(studyDeskSource).toMatch(
        new RegExp(`aria-keyshortcuts=\\{shortcutsEnabled \\? '${key}' : undefined\\}`),
      );
      expect(studyDeskSource).toMatch(
        new RegExp(
          `\\{shortcutsEnabled && <kbd className=\\{styles\\.ratingKey\\}[^>]*>${key}<\\/kbd>\\}`,
        ),
      );
    }
    expect(studyDeskSource).toMatch(/Single-key shortcuts off/);
    expect(studyDeskSource).toMatch(/ref=\{revealButtonRef\}/);
    expect(studyDeskSource).toMatch(/ref=\{firstRatingButtonRef\}/);
    expect(studyDeskSource).toMatch(/firstRatingButtonRef\.current\?\.focus\(\)/);
    expect(studyDeskSource).toMatch(
      /revealButtonRef\.current[\s\S]*undoButtonRef\.current\?\.focus\(\)/,
    );

    expect(studyDeskCssSource).toMatch(
      /\.shortcutToggle\s*\{[\s\S]*?min-height:\s*var\(--target-min,\s*2\.75rem\)/,
    );
    expect(studyDeskCssSource).toMatch(
      /\.shortcutToggle\[aria-pressed="true"\]\s*\{[\s\S]*?background:\s*var\(--accent-tint\)/,
    );
  });
});

describe("Exam QuestionStem keyboard highlight controls & popover focus-exit dismissal (WCAG 2.1.1 / 2.4.11)", () => {
  it("renders keyboard-focusable <mark> highlights that open the highlight popover on Enter/Space", async () => {
    const user = userEvent.setup();
    const onRemoveHighlights = vi.fn();

    render(
      <QuestionStem
        questionId="q-a11y-1"
        text="Calculate vancomycin clearance from steady-state trough."
        highlights={{ "p:0": [{ start: 10, end: 20 }] }}
        onAddHighlights={() => {}}
        onRemoveHighlights={onRemoveHighlights}
      />,
    );

    const mark = screen.getByRole("button", { name: /vancomycin/i });
    expect(mark.tagName).toBe("MARK");
    expect(mark.getAttribute("tabindex")).toBe("0");

    mark.focus();
    await user.keyboard("{Enter}");

    const popover = await screen.findByRole("group", { name: "Text highlight actions" });
    const removeButton = within(popover).getByRole("button", { name: /remove/i });
    expect(removeButton.hasAttribute("disabled")).toBe(false);

    await user.click(removeButton);
    expect(onRemoveHighlights).toHaveBeenCalledTimes(1);
    expect(onRemoveHighlights).toHaveBeenCalledWith("q-a11y-1", [
      { segmentKey: "p:0", range: { start: 10, end: 20 }, maxLength: 56 },
    ]);
  });

  it("retains .stemHighlight:focus-visible tokens and popover focus-exit wiring in Exam.tsx", () => {
    const examSource = readSource("components/finals/Exam.tsx");
    const examCssSource = readSource("components/finals/Exam.module.css");

    const markMatch = examSource.match(/<mark\b[\s\S]*?>[\s\S]*?<\/mark>/);
    expect(markMatch).not.toBeNull();
    const markMarkup = markMatch![0];
    expect(markMarkup).toMatch(/\btabIndex=\{0\}/);
    expect(markMarkup).toMatch(/\brole="button"/);
    expect(markMarkup).toMatch(/\baria-label=\{`[^`]*\$\{part\.text\}[^`]*`\}/);
    expect(markMarkup).toMatch(/\bonKeyDown=\{/);

    expect(examCssSource).toMatch(
      /\.stemHighlight:focus-visible\s*\{[\s\S]*?outline:\s*var\(--focus-ring-width,\s*2px\)\s+solid\s+var\(--focus\);[\s\S]*?outline-offset:\s*var\(--focus-ring-offset,\s*2px\);[\s\S]*?\}/,
    );
    expect(examSource).toMatch(
      /import\s*\{[\s\S]*?\bresolvePopoverFocusExit\b[\s\S]*?\bshouldDismissDeferredFocusExit\b[\s\S]*?\}\s*from\s*"@\/hooks\/use-anchored-popover"/,
    );
    expect(examSource).toMatch(
      /ref=\{clipFallbackMenuRef\}[\s\S]*?className=\{styles\.clipFallbackMenu\}/,
    );
    expect(examSource).toMatch(
      /const handleFallbackFocusOut = \(event: FocusEvent\) => \{[\s\S]*?resolvePopoverFocusExit\([\s\S]*?shouldDismissDeferredFocusExit\([\s\S]*?setClipFallbackQuestion\(null\)/,
    );
    expect(examSource).toMatch(
      /ref=\{highlightPopoverRef\}[\s\S]*?className=\{styles\.highlightPopover\}/,
    );
    expect(examSource).toMatch(
      /const handleFocusOut = \(event: FocusEvent\) => \{[\s\S]*?resolvePopoverFocusExit\([\s\S]*?shouldDismissDeferredFocusExit\(/,
    );
  });
});
