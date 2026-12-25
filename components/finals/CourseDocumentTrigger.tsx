"use client";

import type { ReactNode, RefObject } from "react";
import {
  resolveCourseDocumentTarget,
  type CourseDocumentTargetInput,
} from "@/lib/finals/links";
import { useCitationDrawer } from "./citation-drawer-context";
import { cleanSourceLabel } from "./Shared";

export type CourseDocumentTriggerProps = CourseDocumentTargetInput & {
  children: ReactNode;
  className?: string;
  title?: string;
  "aria-label"?: string;
  onBeforeOpen?: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
};

export function CourseDocumentTrigger({
  children,
  className,
  title,
  "aria-label": ariaLabel,
  onBeforeOpen,
  returnFocusRef,
  ...target
}: CourseDocumentTriggerProps) {
  const { openCitation } = useCitationDrawer();
  const resolved = resolveCourseDocumentTarget(target);

  if (resolved.kind === "citation") {
    const cleanedLabel = resolved.request.label
      ? cleanSourceLabel(resolved.request.label) || resolved.request.label
      : undefined;

    return (
      <button
        type="button"
        className={className}
        title={title}
        aria-label={ariaLabel}
        onClick={(event) => {
          onBeforeOpen?.();
          const trigger = returnFocusRef?.current ?? event.currentTarget;
          openCitation(
            {
              ...resolved.request,
              label: cleanedLabel,
            },
            trigger,
          );
        }}
      >
        {children}
      </button>
    );
  }

  return (
    <a
      href={resolved.href}
      target="_blank"
      rel="noreferrer"
      className={className}
      title={title}
      aria-label={ariaLabel}
    >
      {children}
    </a>
  );
}
