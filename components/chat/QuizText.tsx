"use client";

import { memo, useMemo, type ComponentProps } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import { hasMathSyntax, useMathPlugins } from "./markdown-plugins";

const DISALLOWED_MARKDOWN_ELEMENTS = ["img"];
const EMPTY_REMARK_PLUGINS: NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
> = [];
const EMPTY_REHYPE_PLUGINS: NonNullable<
  ComponentProps<typeof ReactMarkdown>["rehypePlugins"]
> = [];
const QUIZ_COMPONENTS: Components = {
  p: ({ children }) => <span>{children}</span>,
};

export const QuizText = memo(function QuizText({ text }: { text: string }) {
  const mathPlugins = useMathPlugins(hasMathSyntax(text));

  const remarkPlugins = useMemo(
    () => (mathPlugins ? [mathPlugins.remarkMath] : EMPTY_REMARK_PLUGINS),
    [mathPlugins],
  );

  const rehypePlugins = useMemo(
    () => (mathPlugins ? [mathPlugins.rehypeKatex] : EMPTY_REHYPE_PLUGINS),
    [mathPlugins],
  );

  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      disallowedElements={DISALLOWED_MARKDOWN_ELEMENTS}
      components={QUIZ_COMPONENTS}
    >
      {text}
    </ReactMarkdown>
  );
});
