"use client";

import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { AlertCircle, CheckCircle2 } from "lucide-react";
import {
  buildSignInRedirectPath,
  getSignInFeedback,
  type SignInErrorCode,
  type SignInFeedback,
  type SignInMode,
  type SignInStatusCode,
} from "@/lib/signin";
import styles from "./SignInForm.module.css";

type Props = {
  initialMode: SignInMode;
  initialEmail: string;
  initialError: SignInErrorCode | null;
  initialStatus: SignInStatusCode | null;
  initialTokenHash: string;
  returnTo: string;
  guestLabel: string;
};

const MODE_COPY: Readonly<
  Record<SignInMode, { heading: string; subtitle: string; submitLabel: string }>
> = {
  signin: {
    heading: "Sign in",
    subtitle:
      "Sync your saved exams, review queue, and study progress across devices.",
    submitLabel: "Sign in",
  },
  create: {
    heading: "Create account",
    subtitle:
      "Save exams, review progress, and study history across your devices.",
    submitLabel: "Create account",
  },
  reset: {
    heading: "Reset password",
    subtitle:
      "Enter your email address and we will send a link to reset your password.",
    submitLabel: "Send reset link",
  },
  recovery: {
    heading: "Set a new password",
    subtitle: "Choose a new password with at least 8 characters.",
    submitLabel: "Update password",
  },
};

export function SignInForm({
  initialMode,
  initialEmail,
  initialError,
  initialStatus,
  initialTokenHash,
  returnTo,
  guestLabel,
}: Props) {
  const [mode, setMode] = useState<SignInMode>(initialMode);
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [feedback, setFeedback] = useState<SignInFeedback | null>(() =>
    getSignInFeedback(initialError, initialStatus),
  );
  const [recoveryAccessToken, setRecoveryAccessToken] = useState("");
  const [recoveryRefreshToken, setRecoveryRefreshToken] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pendingFocusHeadingRef = useRef(false);

  useEffect(() => {
    if (!pendingFocusHeadingRef.current) return;
    pendingFocusHeadingRef.current = false;
    headingRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    const rawHash = window.location.hash.replace(/^#/, "");
    if (!rawHash) return;
    const hashParams = new URLSearchParams(rawHash);
    const hashType = hashParams.get("type");
    const accessToken = hashParams.get("access_token");
    const refreshToken = hashParams.get("refresh_token") ?? "";
    const hashError = hashParams.get("error") || hashParams.get("error_code");

    const cleanUrl = `${window.location.pathname}${window.location.search}`;
    if (hashType === "recovery" && accessToken) {
      window.history.replaceState(null, "", cleanUrl);
      queueMicrotask(() => {
        pendingFocusHeadingRef.current = true;
        setRecoveryAccessToken(accessToken);
        setRecoveryRefreshToken(refreshToken);
        setMode("recovery");
        setPassword("");
        setConfirmPassword("");
        setFeedback(null);
      });
    } else if (hashError) {
      window.history.replaceState(null, "", cleanUrl);
      queueMicrotask(() => {
        pendingFocusHeadingRef.current = true;
        setMode("reset");
        setPassword("");
        setConfirmPassword("");
        setFeedback(getSignInFeedback("invalid_recovery", null));
      });
    }
  }, []);

  const copy = MODE_COPY[mode];
  const formAction =
    returnTo !== "/"
      ? `/signin?return_to=${encodeURIComponent(returnTo)}`
      : "/signin";
  const resetHref = buildSignInRedirectPath({ returnTo, mode: "reset" });
  const signInHref = buildSignInRedirectPath({ returnTo, mode: "signin" });

  function switchMode(
    nextMode: SignInMode,
    options?: { focusHeading?: boolean },
  ) {
    pendingFocusHeadingRef.current = Boolean(
      options?.focusHeading && nextMode !== mode,
    );
    setMode(nextMode);
    setPassword("");
    setConfirmPassword("");
    setFeedback(null);
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    if (mode === "recovery") {
      if (password.length < 8) {
        event.preventDefault();
        setPassword("");
        setConfirmPassword("");
        setFeedback(getSignInFeedback("password_too_short", null));
        return;
      }
      if (password !== confirmPassword) {
        event.preventDefault();
        setPassword("");
        setConfirmPassword("");
        setFeedback(getSignInFeedback("password_mismatch", null));
      }
    }
  }

  const actionValue =
    mode === "create"
      ? "create"
      : mode === "reset"
        ? "reset"
        : mode === "recovery"
          ? "update_password"
          : "login";

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- Use document navigation on the deployed Vinext router. */}
          <a href="/" className={styles.brandLink}>
            <span className={styles.brandTitle}>P2 Finals Launcher</span>
            <span className={styles.brandSub}>OUCOP 2029</span>
          </a>
          <nav aria-label="Secondary navigation">
            <a href={returnTo} className={styles.headerGuestLink}>
              Continue as guest
            </a>
          </nav>
        </div>
      </header>

      <main id="main-content" className={styles.main}>
        <div className={styles.card}>
          <div>
            <h1 ref={headingRef} tabIndex={-1} className={styles.heading}>
              {copy.heading}
            </h1>
            <p className={styles.subtitle}>{copy.subtitle}</p>
          </div>

          {(mode === "signin" || mode === "create") && (
            <div
              className={styles.segmented}
              role="group"
              aria-label="Authentication mode"
            >
              <button
                type="button"
                aria-pressed={mode === "signin"}
                className={
                  styles.segmentButton +
                  (mode === "signin" ? ` ${styles.segmentButtonActive}` : "")
                }
                onClick={() => switchMode("signin")}
              >
                Sign in
              </button>
              <button
                type="button"
                aria-pressed={mode === "create"}
                className={
                  styles.segmentButton +
                  (mode === "create" ? ` ${styles.segmentButtonActive}` : "")
                }
                onClick={() => switchMode("create")}
              >
                Create account
              </button>
            </div>
          )}

          {feedback && (
            <div
              role="alert"
              className={
                styles.alert +
                " " +
                (feedback.tone === "error"
                  ? styles.alertError
                  : styles.alertSuccess)
              }
            >
              {feedback.tone === "error" ? (
                <AlertCircle
                  size={18}
                  className={styles.alertIcon}
                  aria-hidden="true"
                />
              ) : (
                <CheckCircle2
                  size={18}
                  className={styles.alertIcon}
                  aria-hidden="true"
                />
              )}
              <span>{feedback.message}</span>
            </div>
          )}

          <form
            className={styles.form}
            method="post"
            action={formAction}
            onSubmit={handleSubmit}
          >
            <input type="hidden" name="action" value={actionValue} />
            <input type="hidden" name="return_to" value={returnTo} />
            {mode === "recovery" && initialTokenHash && (
              <input type="hidden" name="token_hash" value={initialTokenHash} />
            )}
            {mode === "recovery" && recoveryAccessToken && (
              <input
                type="hidden"
                name="recovery_access_token"
                value={recoveryAccessToken}
              />
            )}
            {mode === "recovery" && recoveryRefreshToken && (
              <input
                type="hidden"
                name="recovery_refresh_token"
                value={recoveryRefreshToken}
              />
            )}

            {mode !== "recovery" && (
              <div className={styles.field}>
                <label className={styles.label} htmlFor="signin-email">
                  Email
                </label>
                <input
                  id="signin-email"
                  name="email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="student@ouhsc.edu"
                  className={styles.input}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
            )}

            {mode !== "reset" && (
              <div className={styles.field}>
                <div className={styles.labelRow}>
                  <label className={styles.label} htmlFor="signin-password">
                    {mode === "recovery" ? "New password" : "Password"}
                  </label>
                  {mode === "signin" && (
                    <a
                      href={resetHref}
                      className={styles.inlineLink}
                      onClick={(event) => {
                        event.preventDefault();
                        switchMode("reset", { focusHeading: true });
                      }}
                    >
                      Forgot password?
                    </a>
                  )}
                </div>
                <input
                  id="signin-password"
                  name="password"
                  type="password"
                  required
                  minLength={mode === "signin" ? undefined : 8}
                  autoComplete={
                    mode === "signin" ? "current-password" : "new-password"
                  }
                  className={styles.input}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </div>
            )}

            {mode === "recovery" && (
              <div className={styles.field}>
                <label
                  className={styles.label}
                  htmlFor="signin-confirm-password"
                >
                  Confirm new password
                </label>
                <input
                  id="signin-confirm-password"
                  name="confirm_password"
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  className={styles.input}
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
              </div>
            )}

            <button type="submit" className={styles.submitButton}>
              {copy.submitLabel}
            </button>
          </form>

          {(mode === "reset" || mode === "recovery") && (
            <div className={styles.secondaryActionRow}>
              <a
                href={signInHref}
                className={styles.inlineLink}
                onClick={(event) => {
                  event.preventDefault();
                  switchMode("signin", { focusHeading: true });
                }}
              >
                Back to sign in
              </a>
            </div>
          )}
        </div>

        <a href={returnTo} className={styles.guestLink}>
          {guestLabel}
        </a>
      </main>
    </div>
  );
}
