import type { ReactElement } from "react";

export type ChatMarkdownFallbackProps = {
  text: string;
  inline?: boolean;
  className?: string;
};

export function ChatMarkdownFallback({
  text,
  inline = false,
  className,
}: ChatMarkdownFallbackProps): ReactElement {
  return inline ? (
    <span className={className}>{text}</span>
  ) : (
    <div className={className} style={{ whiteSpace: "pre-wrap" }}>
      {text}
    </div>
  );
}

export function QuizTextFallback({ text }: { text: string }): ReactElement {
  return <span>{text}</span>;
}
