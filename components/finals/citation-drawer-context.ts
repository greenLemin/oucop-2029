"use client";

import { createContext, useContext } from "react";

export type CitationRequest = {
  course: string;
  documentId: string;
  page?: number | null;
  label?: string;
  highlightQuery?: string;
  excerpt?: string;
};

export type CitationDrawerContextValue = {
  activeCitation: CitationRequest | null;
  currentPage: number;
  openCitation: (request: CitationRequest, trigger?: HTMLElement | null) => void;
  closeCitation: () => void;
};

export const CitationDrawerContext = createContext<CitationDrawerContextValue | null>(null);

export function useCitationDrawer(): CitationDrawerContextValue {
  const ctx = useContext(CitationDrawerContext);
  if (!ctx) {
    return {
      activeCitation: null,
      currentPage: 1,
      openCitation: () => {},
      closeCitation: () => {},
    };
  }
  return ctx;
}
