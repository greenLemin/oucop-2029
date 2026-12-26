export const CHAT_MARKDOWN_FALLBACK_EXPORTS =
  "ChatMarkdownFallback as ChatMarkdown, QuizTextFallback as QuizText";

export function chatMarkdownStubCode(fallbackModulePath: string): string {
  return `export { ${CHAT_MARKDOWN_FALLBACK_EXPORTS} } from ${JSON.stringify(fallbackModulePath)};
`;
}
