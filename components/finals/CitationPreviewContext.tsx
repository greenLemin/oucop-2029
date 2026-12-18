"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { parseSourceHref } from "@/lib/finals/text";
import type { DocumentSummary, Source } from "@/lib/finals/types";
import { CitationPreviewDrawer, type PreviewTarget } from "./CitationPreviewDrawer";

export type CitationPreviewContextValue = {
  course: string;
  active: PreviewTarget | null;
  openSource: (source: Source, courseOverride?: string) => void;
  openHref: (href: string, label?: string) => boolean;
  close: () => void;
};

const CitationPreviewContext = createContext<CitationPreviewContextValue | null>(null);

export function useCitationPreview(): CitationPreviewContextValue | null {
  return useContext(CitationPreviewContext);
}

export function isPlainLeftClick(event: MouseEvent): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export function CitationPreviewProvider({
  course,
  documents,
  children,
}: {
  course: string;
  documents: DocumentSummary[];
  children: ReactNode;
}) {
  const [active, setActive] = useState<PreviewTarget | null>(null);

  const documentById = useMemo(
    () => new Map(documents.map((doc) => [doc.id, doc])),
    [documents],
  );

  const openSource = useCallback(
    (source: Source, courseOverride?: string) => {
      const targetPage = source.page && source.page > 0 ? source.page : 1;
      setActive({
        course: courseOverride || course,
        documentId: source.documentId,
        page: targetPage,
        citedPage: source.page && source.page > 0 ? source.page : null,
        label: source.label || undefined,
      });
    },
    [course],
  );

  const openHref = useCallback(
    (href: string, label?: string): boolean => {
      const parsed = parseSourceHref(href);
      if (!parsed) return false;
      openSource(
        {
          documentId: parsed.documentId,
          page: parsed.page,
          label: label ?? "",
        },
        parsed.course,
      );
      return true;
    },
    [openSource],
  );

  const close = useCallback(() => setActive(null), []);

  const value = useMemo<CitationPreviewContextValue>(
    () => ({ course, active, openSource, openHref, close }),
    [course, active, openSource, openHref, close],
  );

  const documentMeta =
    active && active.course === course ? documentById.get(active.documentId) : undefined;

  return (
    <CitationPreviewContext.Provider value={value}>
      {children}
      <CitationPreviewDrawer
        target={active}
        documentMeta={documentMeta}
        onClose={close}
      />
    </CitationPreviewContext.Provider>
  );
}
