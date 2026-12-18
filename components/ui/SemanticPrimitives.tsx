import type { CSSProperties, ReactNode, Ref } from "react";

export type HeadingLevel = 1 | 2 | 3;
export type HeadingSize = "page" | "section" | "subsection" | "compact" | "inherit";

export type PageHeadingProps = {
  level: HeadingLevel;
  size?: HeadingSize;
  children: ReactNode;
  id?: string;
  className?: string;
  style?: CSSProperties;
  tabIndex?: number;
  ref?: Ref<HTMLHeadingElement>;
};

export function PageHeading({
  level,
  size = "inherit",
  children,
  id,
  className,
  style,
  tabIndex,
  ref,
}: PageHeadingProps) {
  const Tag = (`h${level}` as const);
  const classes = [
    "semantic-heading",
    size !== "inherit" ? `semantic-heading--${size}` : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Tag id={id} className={classes} style={style} tabIndex={tabIndex} ref={ref}>
      {children}
    </Tag>
  );
}

export type StatusTone = "ready" | "warn" | "urgent" | "flagged" | "info";

export type StatusBadgeProps = {
  tone: StatusTone;
  icon: ReactNode;
  label: string;
  compact?: boolean;
  className?: string;
  role?: string;
  title?: string;
  "aria-label"?: string;
};

export function StatusBadge({
  tone,
  icon,
  label,
  compact = false,
  className,
  role,
  title,
  "aria-label": ariaLabel,
}: StatusBadgeProps) {
  const classes = [
    "semantic-status-badge",
    `semantic-status-badge--${tone}`,
    compact ? "semantic-status-badge--compact" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span className={classes} data-tone={tone} role={role} title={title} aria-label={ariaLabel}>
      <span className="semantic-status-icon" aria-hidden="true">
        {icon}
      </span>
      <span className={compact ? "sr-only" : "semantic-status-label"}>{label}</span>
    </span>
  );
}

export function formatActionLabel(action: string, context: string, separator = ": "): string {
  const trimmedContext = context.trim();
  return trimmedContext ? `${action}${separator}${trimmedContext}` : action;
}

export type ActionLabelProps = {
  action: string;
  context: string;
  separator?: string;
};

export function ActionLabel({ action, context, separator = ": " }: ActionLabelProps) {
  const trimmedContext = context.trim();
  return (
    <>
      {action}
      {trimmedContext ? <span className="sr-only">{`${separator}${trimmedContext}`}</span> : null}
    </>
  );
}
