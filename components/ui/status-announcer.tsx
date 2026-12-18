export type StatusAnnouncerProps = {
  message?: string | null;
  srOnly?: boolean;
  as?: "span" | "div" | "p" | "small";
  className?: string;
  id?: string;
};

export function StatusAnnouncer({
  message,
  srOnly = false,
  as = "span",
  className,
  id,
}: StatusAnnouncerProps) {
  const hasMessage = Boolean(message?.trim());
  const Tag = as;

  return (
    <Tag
      id={id}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={srOnly || !hasMessage ? "sr-only" : className}
    >
      {hasMessage ? message : null}
    </Tag>
  );
}
