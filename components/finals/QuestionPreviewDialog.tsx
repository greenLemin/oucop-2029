"use client";

import { useId, useState } from "react";
import { ModalDialog } from "./ConfirmDialog";
import styles from "./QuestionPreviewDialog.module.css";

export type PreviewQuestion = {
  number: number;
  stem: string;
  kind?: "calculation" | "multiple-choice";
};

function QuestionPreviewContent({
  questions,
  canReplace,
  replaceUnavailableReason,
  onClose,
  onReplace,
}: {
  questions: PreviewQuestion[];
  canReplace: boolean;
  replaceUnavailableReason?: string;
  onClose: () => void;
  onReplace: (number: number) => Promise<void> | void;
}) {
  const groupName = useId();
  const [selectedNumber, setSelectedNumber] = useState<number>(questions[0]?.number ?? 1);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");

  async function handleReplace() {
    if (!canReplace || busy || !questions.some((q) => q.number === selectedNumber)) return;
    setBusy(true);
    setActionError("");
    try {
      await onReplace(selectedNumber);
      onClose();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not create a replacement copy.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className={styles.copy}>
        {canReplace
          ? "Inspect each question stem below, then select one question to replace in a revised copy of this exam. Existing attempts stay untouched."
          : replaceUnavailableReason || "Inspect the question stems in this exam. Answer keys and rationales are hidden during preview."}
      </p>
      <div className={styles.list} role="radiogroup" aria-label="Exam questions">
        {questions.map((question) => {
          const isSelected = selectedNumber === question.number;
          return (
            <label
              key={question.number}
              className={styles.item}
              data-selected={isSelected ? "true" : "false"}
            >
              <input
                type="radio"
                name={groupName}
                value={question.number}
                checked={isSelected}
                disabled={busy}
                onChange={() => setSelectedNumber(question.number)}
              />
              <span className={styles.itemBody}>
                <span className={styles.itemHeader}>
                  <span className={styles.number}>Question {question.number}</span>
                  {question.kind && (
                    <span className={styles.kind}>
                      {question.kind === "calculation" ? "Calculation" : "Multiple choice"}
                    </span>
                  )}
                </span>
                <span className={styles.stem}>{question.stem}</span>
              </span>
            </label>
          );
        })}
      </div>
      {actionError && (
        <p className="notice error app-dialog-error" role="alert">
          {actionError}
        </p>
      )}
      <div className={styles.actions}>
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
          Close
        </button>
        {canReplace && (
          <button
            type="button"
            className="button primary"
            disabled={busy || !questions.length}
            onClick={() => void handleReplace()}
          >
            {busy ? "Creating copy…" : `Replace Q${selectedNumber} in a new copy`}
          </button>
        )}
      </div>
    </>
  );
}

export function QuestionPreviewDialog({
  open,
  title,
  loading = false,
  error = "",
  questions,
  canReplace,
  replaceUnavailableReason,
  onClose,
  onReplace,
}: {
  open: boolean;
  title: string;
  loading?: boolean;
  error?: string;
  questions: PreviewQuestion[];
  canReplace: boolean;
  replaceUnavailableReason?: string;
  onClose: () => void;
  onReplace: (number: number) => Promise<void> | void;
}) {
  return (
    <ModalDialog open={open} title={title} wide onClose={onClose}>
      {loading ? (
        <p className={styles.status} role="status" aria-live="polite">
          Loading question stems…
        </p>
      ) : error ? (
        <>
          <p className="notice error" role="alert">
            {error}
          </p>
          <div className={styles.actions}>
            <button type="button" className="button secondary" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      ) : questions.length === 0 ? (
        <>
          <p className={styles.status}>No questions are available to inspect for this exam.</p>
          <div className={styles.actions}>
            <button type="button" className="button secondary" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      ) : open ? (
        <QuestionPreviewContent
          key={`${title}-${questions.length}-${questions[0]?.number ?? 0}`}
          questions={questions}
          canReplace={canReplace}
          replaceUnavailableReason={replaceUnavailableReason}
          onClose={onClose}
          onReplace={onReplace}
        />
      ) : null}
    </ModalDialog>
  );
}
