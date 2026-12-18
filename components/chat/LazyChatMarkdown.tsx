"use client";

import { lazy, memo, Suspense } from "react";
import type { ChatMarkdownProps } from "./ChatMarkdown";

export type { ChatMarkdownProps };

let chatMarkdownModulePromise: Promise<typeof import("./ChatMarkdown")> | null =
  null;

export function preloadChatMarkdown(): Promise<typeof import("./ChatMarkdown")> {
  if (!chatMarkdownModulePromise) {
    chatMarkdownModulePromise = import("./ChatMarkdown").catch((error) => {
      chatMarkdownModulePromise = null;
      throw error;
    });
  }
  return chatMarkdownModulePromise;
}

const LazyChatMarkdownImpl = lazy(() =>
  preloadChatMarkdown().then((mod) => ({ default: mod.ChatMarkdown })),
);

const LazyQuizTextImpl = lazy(() =>
  preloadChatMarkdown().then((mod) => ({ default: mod.QuizText })),
);

export const ChatMarkdown = memo(function ChatMarkdown(
  props: ChatMarkdownProps,
) {
  const fallback = props.inline ? (
    <span className={props.className}>{props.text}</span>
  ) : (
    <div className={props.className} style={{ whiteSpace: "pre-wrap" }}>
      {props.text}
    </div>
  );

  return (
    <Suspense fallback={fallback}>
      <LazyChatMarkdownImpl {...props} />
    </Suspense>
  );
});

export const QuizText = memo(function QuizText({ text }: { text: string }) {
  return (
    <Suspense fallback={<span>{text}</span>}>
      <LazyQuizTextImpl text={text} />
    </Suspense>
  );
});
