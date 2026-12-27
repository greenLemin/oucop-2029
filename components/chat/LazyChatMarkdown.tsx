"use client";

import {
  Component,
  createElement,
  memo,
  Suspense,
  use,
  type ReactNode,
} from "react";
import { StatusAnnouncer } from "@/components/ui/status-announcer";
import type { ChatMarkdownProps } from "./ChatMarkdown";
import {
  ChatMarkdownFallback,
  QuizTextFallback,
} from "./ChatMarkdownFallback";

export type { ChatMarkdownProps };

type ChatMarkdownModule = typeof import("./ChatMarkdown");
type ChatMarkdownLoader = () => Promise<ChatMarkdownModule>;
type QuizTextModule = typeof import("./QuizText");
type QuizTextLoader = () => Promise<QuizTextModule>;

const defaultLoadChatMarkdown: ChatMarkdownLoader = () =>
  import("./ChatMarkdown");
const defaultLoadQuizText: QuizTextLoader = () => import("./QuizText");

let chatMarkdownLoader: ChatMarkdownLoader = defaultLoadChatMarkdown;
let chatMarkdownModule: ChatMarkdownModule | null = null;
let chatMarkdownModulePromise: Promise<ChatMarkdownModule> | null = null;
let chatMarkdownFailed = false;

let quizTextLoader: QuizTextLoader = defaultLoadQuizText;
let quizTextModule: QuizTextModule | null = null;
let quizTextModulePromise: Promise<QuizTextModule> | null = null;
let quizTextFailed = false;

const loadedListeners = new Set<() => void>();

function notifyChatMarkdownLoaded(): void {
  for (const listener of loadedListeners) {
    listener();
  }
}

function subscribeChatMarkdownLoaded(listener: () => void): () => void {
  loadedListeners.add(listener);
  return () => {
    loadedListeners.delete(listener);
  };
}

function loadChatMarkdownModule(): Promise<ChatMarkdownModule> {
  if (chatMarkdownModule) {
    return Promise.resolve(chatMarkdownModule);
  }
  if (!chatMarkdownModulePromise) {
    chatMarkdownFailed = false;
    const promise = chatMarkdownLoader().then(
      (mod) => {
        chatMarkdownModule = mod;
        chatMarkdownFailed = false;
        notifyChatMarkdownLoaded();
        return mod;
      },
      (error) => {
        chatMarkdownFailed = true;
        throw error;
      },
    );
    // Prevent unhandled rejection noise when the promise rejects before a consumer attaches.
    promise.catch(() => {});
    chatMarkdownModulePromise = promise;
  }
  return chatMarkdownModulePromise;
}

function retryChatMarkdownModule(): Promise<ChatMarkdownModule> {
  if (chatMarkdownModule) {
    return Promise.resolve(chatMarkdownModule);
  }
  chatMarkdownModulePromise = null;
  chatMarkdownFailed = false;
  return loadChatMarkdownModule();
}

export function preloadChatMarkdown(): Promise<ChatMarkdownModule | null> {
  const promise = chatMarkdownFailed
    ? retryChatMarkdownModule()
    : loadChatMarkdownModule();
  return promise.catch(() => null);
}

function loadQuizTextModule(): Promise<QuizTextModule> {
  if (quizTextModule) {
    return Promise.resolve(quizTextModule);
  }
  if (!quizTextModulePromise) {
    quizTextFailed = false;
    const promise = quizTextLoader().then(
      (mod) => {
        quizTextModule = mod;
        quizTextFailed = false;
        return mod;
      },
      (error) => {
        quizTextFailed = true;
        throw error;
      },
    );
    promise.catch(() => {});
    quizTextModulePromise = promise;
  }
  return quizTextModulePromise;
}

function retryQuizTextModule(): Promise<QuizTextModule> {
  if (quizTextModule) {
    return Promise.resolve(quizTextModule);
  }
  quizTextModulePromise = null;
  quizTextFailed = false;
  return loadQuizTextModule();
}

export function preloadQuizText(): Promise<QuizTextModule | null> {
  const promise = quizTextFailed ? retryQuizTextModule() : loadQuizTextModule();
  return promise.catch(() => null);
}

/** @internal Test hook to simulate chunk load failures and recovery. */
export function __setChatMarkdownLoaderForTests(
  loader: ChatMarkdownLoader | null,
): void {
  chatMarkdownLoader = loader ?? defaultLoadChatMarkdown;
  chatMarkdownModule = null;
  chatMarkdownModulePromise = null;
  chatMarkdownFailed = false;
}

/** @internal Test hook to simulate QuizText chunk load failures and recovery. */
export function __setQuizTextLoaderForTests(
  loader: QuizTextLoader | null,
): void {
  quizTextLoader = loader ?? defaultLoadQuizText;
  quizTextModule = null;
  quizTextModulePromise = null;
  quizTextFailed = false;
}

type MarkdownErrorBoundaryProps = {
  fallback: ReactNode;
  allowRetry: boolean;
  children: ReactNode;
};

type MarkdownErrorBoundaryState = {
  hasError: boolean;
  canRetry: boolean;
  retrying: boolean;
  retryFailed: boolean;
  statusMessage: string;
};

/** @internal Exported for verification tests. */
export class MarkdownErrorBoundary extends Component<
  MarkdownErrorBoundaryProps,
  MarkdownErrorBoundaryState
> {
  state: MarkdownErrorBoundaryState = {
    hasError: false,
    canRetry: false,
    retrying: false,
    retryFailed: false,
    statusMessage: "",
  };

  private mounted = false;
  private unsubscribeLoaded: (() => void) | null = null;
  private retryInitiatedHere = false;

  static getDerivedStateFromError(): Partial<MarkdownErrorBoundaryState> {
    return {
      hasError: true,
      canRetry: chatMarkdownFailed,
      retrying: false,
      retryFailed: false,
      statusMessage: "",
    };
  }

  componentDidMount(): void {
    this.mounted = true;
    this.unsubscribeLoaded = subscribeChatMarkdownLoaded(
      this.handleModuleLoaded,
    );
  }

  componentWillUnmount(): void {
    this.mounted = false;
    this.unsubscribeLoaded?.();
    this.unsubscribeLoaded = null;
  }

  componentDidCatch(): void {
    // Error is intentionally contained locally so ChatDesk remains mounted.
    if (this.props.allowRetry && this.mounted) {
      this.setState((prev) =>
        prev.statusMessage
          ? null
          : { statusMessage: "Rich formatting unavailable. Showing plain text." },
      );
    }
  }

  private handleModuleLoaded = (): void => {
    if (!this.mounted || !this.state.hasError) return;
    const announceRestored = this.props.allowRetry && this.retryInitiatedHere;
    this.retryInitiatedHere = false;
    this.setState({
      hasError: false,
      canRetry: false,
      retrying: false,
      retryFailed: false,
      statusMessage: announceRestored ? "Rich formatting restored." : "",
    });
  };

  private handleRetry = (): void => {
    if (this.state.retrying) return;
    if (chatMarkdownModule) {
      this.setState({
        retrying: false,
        retryFailed: true,
        statusMessage: "Rich formatting is still unavailable.",
      });
      return;
    }
    this.retryInitiatedHere = true;
    this.setState({
      retrying: true,
      statusMessage: "Retrying rich formatting…",
    });

    void retryChatMarkdownModule().then(
      () => {
        if (!this.mounted || !this.state.hasError) return;
        this.retryInitiatedHere = false;
        this.setState({
          hasError: false,
          canRetry: false,
          retrying: false,
          retryFailed: false,
          statusMessage: "Rich formatting restored.",
        });
      },
      () => {
        if (!this.mounted) return;
        this.retryInitiatedHere = false;
        this.setState({
          retrying: false,
          retryFailed: true,
          statusMessage: "Rich formatting is still unavailable.",
        });
      },
    );
  };

  render(): ReactNode {
    const { hasError, canRetry, retrying, retryFailed, statusMessage } =
      this.state;
    const { allowRetry, fallback, children } = this.props;

    if (hasError) {
      if (!allowRetry) {
        return fallback;
      }

      return (
        <div className="chat-markdown-fallback-wrap">
          {fallback}
          <div className="chat-markdown-fallback-notice" role="note">
            <span className="chat-markdown-fallback-text">
              {retryFailed
                ? "Rich formatting is still unavailable."
                : "Rich formatting unavailable."}
            </span>
            {canRetry ? (
              <button
                type="button"
                className="chat-markdown-retry-btn"
                onClick={this.handleRetry}
                disabled={retrying}
              >
                {retrying ? "Retrying…" : "Retry formatting"}
              </button>
            ) : null}
          </div>
          <StatusAnnouncer srOnly message={statusMessage} />
        </div>
      );
    }

    if (allowRetry && statusMessage) {
      return (
        <>
          {children}
          <StatusAnnouncer srOnly message={statusMessage} />
        </>
      );
    }

    return children;
  }
}

function LazyChatMarkdownContent(props: ChatMarkdownProps) {
  const mod = chatMarkdownModule ?? use(loadChatMarkdownModule());
  return createElement(mod.ChatMarkdown, props);
}

function LazyQuizTextContent({ text }: { text: string }) {
  const mod = quizTextModule ?? use(loadQuizTextModule());
  return createElement(mod.QuizText, { text });
}

export const ChatMarkdown = memo(function ChatMarkdown(
  props: ChatMarkdownProps,
) {
  const fallback = (
    <ChatMarkdownFallback
      text={props.text}
      inline={props.inline}
      className={props.className}
    />
  );

  return (
    <MarkdownErrorBoundary fallback={fallback} allowRetry={!props.inline}>
      <Suspense fallback={fallback}>
        <LazyChatMarkdownContent {...props} />
      </Suspense>
    </MarkdownErrorBoundary>
  );
});

export const QuizText = memo(function QuizText({ text }: { text: string }) {
  const fallback = <QuizTextFallback text={text} />;

  return (
    <MarkdownErrorBoundary fallback={fallback} allowRetry={false}>
      <Suspense fallback={fallback}>
        <LazyQuizTextContent text={text} />
      </Suspense>
    </MarkdownErrorBoundary>
  );
});
