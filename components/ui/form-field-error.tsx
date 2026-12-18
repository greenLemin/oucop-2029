export type FormFieldErrorProps = {
  id: string;
  message?: string | null;
  className?: string;
};

export function FormFieldError({
  id,
  message,
  className,
}: FormFieldErrorProps) {
  const hasMessage = Boolean(message?.trim());

  return (
    <p
      id={id}
      role="alert"
      aria-atomic="true"
      className={hasMessage ? className : "sr-only"}
    >
      {hasMessage ? message : null}
    </p>
  );
}
