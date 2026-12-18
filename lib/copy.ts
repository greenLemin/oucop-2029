export const COPY = {
  chat: {
    statusDialog: {
      title: "AI status",
      description:
        "Check AI service availability. Checks can take up to a minute per model.",
      smartSearchLabel: "Smart course search",
      textSearchFallback: "Text search",
      checkButton: "Check",
      checkingButton: "Checking…",
      available: "Available",
      unavailable: "Unavailable",
      unchecked: "Unchecked",
    },
    conversationSpace: {
      heading: "Conversation space",
      ariaLabel: (pct: number) => `Conversation space used: ${pct}%`,
      title: (pct: number) => `Conversation space: ${pct}% used`,
      summary: (pct: number, hasCompacted: boolean) =>
        `${pct}% of this chat’s conversation space is in use. ${
          hasCompacted
            ? "Earlier messages were automatically summarized so you can keep going."
            : "Earlier messages are summarized automatically when needed."
        }`,
    },
    modelPicker: {
      unavailablePill: "AI unavailable",
      emptyOwner:
        "No models are ready yet. Check AI status in the sidebar to verify the AI service.",
      emptyStudent:
        "AI chat is temporarily unavailable. Try again in a moment, or switch to Premade exams.",
    },
  },
  examBuilder: {
    rateLimitPause:
      "The AI service paused briefly and saved your completed questions.",
    testCourseUnavailable: "The exam builder test course is unavailable.",
    testEvidenceUnavailable: "The exam builder test found no course evidence.",
    invalidTestCycle: "Choose a builder test cycle from one to three.",
  },
  ownerSettings: {
    navLabel: "Owner settings",
    eyebrow: "Owner tools",
    title: "Owner settings",
    description:
      "Manage course files, verify search and AI connections, and review reported questions.",
    tabs: {
      courseSetup: "Course setup",
      questionMaintenance: "Question maintenance",
    },
    maintenanceDisabled:
      "Course file maintenance is turned off in this environment. Switch to Question maintenance to review reported questions.",
  },
  courseSetup: {
    checkingModel: (profile: "primary" | "alternate") =>
      `Checking the ${profile} AI service model…`,
    builderLabel: (profile: "primary" | "alternate") =>
      profile === "primary"
        ? "Primary exam builder"
        : "Alternate exam builder",
    testingBuilderCycle: (label: string, cycle: number) =>
      `Testing ${label.toLowerCase()} · cycle ${cycle} of 3…`,
    searchModes: {
      smartAndText: "smart course search and text search",
      textOnly: "text search",
    },
    embeddedProgress: (embedded: number, chunks: number) =>
      `${embedded} of ${chunks} sections indexed for smart search.`,
    indexFileLabel: "Course index file",
    importIndexButton: "Import course index",
    checkSmartSearchButton: "Check smart search",
    buildSmartSearchButton: "Build smart search index",
    builderHeading: "Exam builder checks",
    builderDescription:
      "Run three verification cycles before enabling an alternate exam builder model.",
    testPrimaryBuilderButton: "Test primary exam builder",
    testAlternateBuilderButton: "Test alternate exam builder",
    probeFailed: (detail: string) => `AI service check failed: ${detail}`,
  },
  questionMaintenance: {
    testReviewButton: "Test AI review",
    testReviewSuccess:
      "AI review selected the expected answer and verified its citations.",
    reportRefreshed: "Report status refreshed.",
    reviewCheckFailed: (kind: string) =>
      `AI service review check failed (${kind}).`,
    invalidReview: (fields: string[]) =>
      `The AI service returned an invalid review${
        fields.length ? ` (${fields.join(", ")}).` : "."
      }`,
  },
  aiOverview: {
    smartSearchVerified: "Smart course search verified",
    textSearchAvailable: "Text search available",
  },
} as const;
