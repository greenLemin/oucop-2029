export function ChatErrorBanner(props: {
  error: string;
  signInHref?: string;
  retryAvailable?: boolean;
  busy?: boolean;
  onRetryError?: () => void;
  onDismissError: () => void;
}) {
  if (!props.error) return null;
  return (
    <div role="alert" className="chat-error-banner">
      <span className="chat-error-text">{props.error}</span>
      <div className="chat-error-actions">
        {props.signInHref ? (
          <a
            className="chat-error-retry chat-error-signin"
            href={props.signInHref}
            target="_top"
          >
            Sign in
          </a>
        ) : (
          props.onRetryError &&
          props.retryAvailable !== false && (
            <button
              type="button"
              className="chat-error-retry"
              disabled={props.busy}
              onClick={props.onRetryError}
            >
              Retry
            </button>
          )
        )}
        <button
          type="button"
          className="chat-error-dismiss"
          onClick={props.onDismissError}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}