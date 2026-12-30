export type ActiveExamFilter = "all" | "unanswered" | "partial" | "flagged";

export type ExamFooterCta = "next" | "show-all" | "submit" | "finish-review" | "none";

export type ExamNavigationInput = {
  submitted: boolean;
  totalQuestions: number;
  currentIndex: number;
  activeFilter: ActiveExamFilter;
  shownIndices: readonly number[];
};

export type ExamNavigationState = {
  effectiveActiveFilter: ActiveExamFilter;
  didFallbackToAll: boolean;
  activeIndex: number;
  shownCount: number;
  canGoPrev: boolean;
  canGoNext: boolean;
  isLastInShown: boolean;
  prevIndex: number | null;
  nextIndex: number | null;
  footerCta: ExamFooterCta;
};

export function resolveEffectiveActiveFilter(opts: {
  submitted: boolean;
  activeFilter: ActiveExamFilter;
  filteredCount: number;
}): ActiveExamFilter {
  if (opts.submitted || opts.activeFilter === "all") return opts.activeFilter;
  return opts.filteredCount > 0 ? opts.activeFilter : "all";
}

export function resolveActiveFilterTargetIndex(opts: {
  filter: ActiveExamFilter;
  matchingIndices: readonly number[];
  currentIndex: number;
}): number | null {
  if (opts.filter === "all" || opts.matchingIndices.length === 0) return null;
  if (opts.matchingIndices.includes(opts.currentIndex)) return null;
  return opts.matchingIndices[0] ?? null;
}

export function resolveExamNavigation(opts: ExamNavigationInput): ExamNavigationState {
  const { submitted, totalQuestions, currentIndex, activeFilter, shownIndices } = opts;
  const effectiveActiveFilter = resolveEffectiveActiveFilter({
    submitted,
    activeFilter,
    filteredCount: shownIndices.length,
  });
  const didFallbackToAll =
    !submitted && activeFilter !== "all" && shownIndices.length === 0 && totalQuestions > 0;

  if (!submitted && effectiveActiveFilter === "all") {
    const activeIndex =
      currentIndex >= 0 && currentIndex < totalQuestions ? currentIndex : -1;
    const canGoPrev = activeIndex > 0;
    const canGoNext = activeIndex >= 0 && activeIndex < totalQuestions - 1;
    const isLastInShown = totalQuestions > 0 && activeIndex === totalQuestions - 1;
    const footerCta: ExamFooterCta = canGoNext
      ? "next"
      : isLastInShown
        ? "submit"
        : "none";

    return {
      effectiveActiveFilter,
      didFallbackToAll,
      activeIndex,
      shownCount: totalQuestions,
      canGoPrev,
      canGoNext,
      isLastInShown,
      prevIndex: canGoPrev ? activeIndex - 1 : null,
      nextIndex: canGoNext ? activeIndex + 1 : null,
      footerCta,
    };
  }

  const shownCount = shownIndices.length;
  const activeIndex = shownIndices.indexOf(currentIndex);
  const canGoPrev = activeIndex > 0 || (activeIndex === -1 && shownCount > 0);
  const canGoNext =
    (activeIndex >= 0 && activeIndex < shownCount - 1) ||
    (activeIndex === -1 && shownCount > 0);
  const isLastInShown = shownCount > 0 && activeIndex === shownCount - 1;

  let prevIndex: number | null = null;
  if (canGoPrev) {
    if (activeIndex > 0) {
      prevIndex = shownIndices[activeIndex - 1] ?? null;
    } else {
      for (let i = shownCount - 1; i >= 0; i -= 1) {
        const candidate = shownIndices[i];
        if (candidate < currentIndex) {
          prevIndex = candidate;
          break;
        }
      }
      prevIndex ??= shownIndices[shownCount - 1] ?? null;
    }
  }

  let nextIndex: number | null = null;
  if (canGoNext) {
    if (activeIndex >= 0) {
      nextIndex = shownIndices[activeIndex + 1] ?? null;
    } else {
      nextIndex =
        shownIndices.find((candidate) => candidate > currentIndex) ??
        shownIndices[0] ??
        null;
    }
  }

  let footerCta: ExamFooterCta;
  if (canGoNext) {
    footerCta = "next";
  } else if (submitted) {
    footerCta = isLastInShown ? "finish-review" : "none";
  } else {
    footerCta = "show-all";
  }

  return {
    effectiveActiveFilter,
    didFallbackToAll,
    activeIndex,
    shownCount,
    canGoPrev,
    canGoNext,
    isLastInShown,
    prevIndex,
    nextIndex,
    footerCta,
  };
}

export function formatQuestionSubsetSuffix(opts: {
  submitted: boolean;
  resultFilter: string;
  activeFilter: ActiveExamFilter;
  activeIndex: number;
  shownCount: number;
}): string {
  if (opts.submitted) {
    if (opts.resultFilter === "all" || opts.shownCount <= 0 || opts.activeIndex < 0) {
      return "";
    }
    return ` · ${opts.resultFilter} ${opts.activeIndex + 1} of ${opts.shownCount}`;
  }
  if (opts.activeFilter === "all" || opts.shownCount <= 0) {
    return "";
  }
  if (opts.activeIndex >= 0) {
    return ` · ${opts.activeFilter} ${opts.activeIndex + 1} of ${opts.shownCount}`;
  }
  return ` · ${opts.shownCount} ${opts.activeFilter} left`;
}

export function formatActiveFilterClearedMessage(
  filter: Exclude<ActiveExamFilter, "all">,
  totalQuestions: number,
): string {
  const unit = totalQuestions === 1 ? "question" : "questions";
  return `No ${filter} questions remaining. Showing all ${totalQuestions} ${unit}.`;
}
