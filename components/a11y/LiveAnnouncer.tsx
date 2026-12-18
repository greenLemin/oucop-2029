"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type AnnouncePoliteness = "polite" | "assertive";

type AnnounceFn = (message: string, politeness?: AnnouncePoliteness) => void;

const noop: AnnounceFn = () => {};

const LiveAnnouncerContext = createContext<AnnounceFn>(noop);

export function LiveAnnouncerProvider({ children }: { children: ReactNode }) {
  const [politeMessage, setPoliteMessage] = useState("");
  const [assertiveMessage, setAssertiveMessage] = useState("");
  const politeRaf = useRef<number | null>(null);
  const assertiveRaf = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (politeRaf.current !== null) cancelAnimationFrame(politeRaf.current);
      if (assertiveRaf.current !== null) cancelAnimationFrame(assertiveRaf.current);
    };
  }, []);

  const announce = useCallback<AnnounceFn>((message, politeness = "polite") => {
    const trimmed = message.trim();
    if (!trimmed || typeof window === "undefined") return;

    if (politeness === "assertive") {
      if (assertiveRaf.current !== null) cancelAnimationFrame(assertiveRaf.current);
      setAssertiveMessage("");
      assertiveRaf.current = requestAnimationFrame(() => {
        assertiveRaf.current = null;
        setAssertiveMessage(trimmed);
      });
    } else {
      if (politeRaf.current !== null) cancelAnimationFrame(politeRaf.current);
      setPoliteMessage("");
      politeRaf.current = requestAnimationFrame(() => {
        politeRaf.current = null;
        setPoliteMessage(trimmed);
      });
    }
  }, []);

  return (
    <LiveAnnouncerContext.Provider value={announce}>
      {children}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {politeMessage}
      </div>
      <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
        {assertiveMessage}
      </div>
    </LiveAnnouncerContext.Provider>
  );
}

export function useAnnounce(): AnnounceFn {
  return useContext(LiveAnnouncerContext);
}
