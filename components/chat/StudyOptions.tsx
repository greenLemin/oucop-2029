"use client";

import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { modes, type Preferences } from "@/lib/chat/study";
import type { Message } from "./types";
import type { useStudy } from "../finals/useStudy";
import { ChatMarkdown } from "./ChatMarkdown";
import { cardCitationSources, cardLines } from "./flashcards";
import styles from "./StudyOptions.module.css";

export { cardLines };

export function StudyOptions({
  value,
  set,
  ocr,
  setOcr,
  busy,
}: {
  value: Preferences;
  set: (value: Preferences) => void;
  ocr: boolean;
  setOcr: (v: boolean) => void;
  busy: boolean;
}) {
  const modeId = useId();
  const practice = value.mode === "quiz" || value.mode === "cards";
  return (
    <div className={styles.tools} role="group" aria-label="Study settings">
      <div className={styles.modeGroup}>
        <label className={styles.modeLabel} htmlFor={modeId}>
          Study mode
        </label>
        <select
          id={modeId}
          disabled={busy}
          value={value.mode}
          onChange={(e) =>
            set({ ...value, mode: e.target.value as Preferences["mode"] })
          }
        >
          {Object.entries(modes).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {practice ? (
        <>
          <select
            disabled={busy}
            aria-label="Number of items"
            value={value.count}
            onChange={(e) => set({ ...value, count: Number(e.target.value) })}
          >
            {[1, 3, 5, 8, 10, 12].map((n) => (
              <option key={n} value={n}>
                {n} {value.mode === "quiz" ? "Q" : n === 1 ? "card" : "cards"}
              </option>
            ))}
          </select>
          <select
            disabled={busy}
            aria-label="Difficulty"
            value={value.difficulty}
            onChange={(e) =>
              set({
                ...value,
                difficulty: e.target.value as Preferences["difficulty"],
              })
            }
          >
            <option value="foundational">Foundational</option>
            <option value="exam">Exam level</option>
            <option value="challenge">Challenge</option>
          </select>
        </>
      ) : (
        <select
          aria-label="Answer length"
          disabled={busy}
          value={value.depth}
          onChange={(e) =>
            set({ ...value, depth: e.target.value as Preferences["depth"] })
          }
        >
          <option value="brief">Brief</option>
          <option value="standard">Standard</option>
          <option value="detailed">Detailed</option>
        </select>
      )}
      <label
        className={styles.ocrLabel}
        title="Read scanned pages on this device when attaching a PDF"
      >
        <input
          type="checkbox"
          checked={ocr}
          disabled={busy}
          onChange={(e) => setOcr(e.target.checked)}
        />{" "}
        Scan PDFs
      </label>
    </div>
  );
}
export type Library = ReturnType<typeof useStudy> & {
  href: string;
  review: string;
};

function FlashcardItem({
  title,
  body,
  citations,
  defaultOpen,
}: {
  title: string;
  body: string;
  citations?: Message["citations"];
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      className={styles.card}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className={styles.cardSummary}>
        <span className={styles.cardTitle}>
          <ChatMarkdown text={title} citations={citations} inline />
        </span>
        <ChevronDown
          size={16}
          className={styles.cardChevron}
          aria-hidden="true"
        />
      </summary>
      <div className={`${styles.cardBody} chat-markdown`}>
        <ChatMarkdown text={body} citations={citations} />
      </div>
    </details>
  );
}

export function SaveResponse({
  m,
  library,
  follow,
}: {
  m: Message;
  library?: Library;
  follow: (prompt: string) => void;
}) {
  const cards = cardLines(m);
  const id = "answer-" + m.id;
  const saved =
    library?.items.some((i) => i.id === id) ||
    (cards.length > 0 &&
      cards.every((c) =>
        library?.items.some(
          (i) =>
            i.kind === "card" &&
            i.title.trim().toLowerCase() === c.title.trim().toLowerCase(),
        ),
      ));
  const sources =
    m.quiz?.attempt?.results.flatMap(({ source }) =>
      source ? [{ label: source.label, href: source.href }] : [],
    ) ?? m.citations?.map(({ label, href }) => ({ label, href }));
  const body = m.quiz
    ? m.quiz.questions
        .map((q, i) => {
          const result = m.quiz?.attempt?.results.find((r) => r.id === q.id);
          return [
            String(i + 1) + ". " + q.prompt,
            ...q.choices,
            result
              ? "Correct answer: " +
                q.choices[result.answer] +
                " — " +
                result.rationale
              : "",
          ].join("\n");
        })
        .join("\n\n")
    : m.text;
  return (
    <section className={styles.saved}>
      {cards.length > 0 && (
        <div className={styles.cardList}>
          {cards.map((c, i) => (
            <FlashcardItem
              key={i}
              title={c.title}
              body={c.body}
              citations={m.citations}
              defaultOpen={i === 0}
            />
          ))}
        </div>
      )}
      <div className={styles.actions}>
        {library &&
          (saved ? (
            <a href={library.review}>Saved in Review</a>
          ) : cards.length ? (
            <button
              type="button"
              onClick={() => {
                const seen = new Set(
                  library.items
                    .filter((i) => i.kind === "card")
                    .map((i) => i.title.trim().toLowerCase()),
                );
                cards.forEach((c, i) => {
                  const key = c.title.trim().toLowerCase();
                  if (!seen.has(key)) {
                    library.save({
                      ...c,
                      kind: "card",
                      id: id + "-" + i,
                      href: library.href,
                      sources: cardCitationSources(c, m.citations),
                      dueAt: Date.now(),
                      updatedAt: Date.now(),
                    });
                    seen.add(key);
                  }
                });
              }}
              disabled={cards.every((c) =>
                library.items.some(
                  (i) =>
                    i.kind === "card" &&
                    i.title.trim().toLowerCase() ===
                      c.title.trim().toLowerCase(),
                ),
              )}
            >
              Save cards to Review
            </button>
          ) : (
            <button
              type="button"
              disabled={body.length > 65000}
              onClick={() =>
                library.save({
                  kind: m.quiz ? "quiz" : "guide",
                  id,
                  href: library.href,
                  title:
                    m.quiz?.title ||
                    m.text
                      .replace(/[#*]/g, "")
                      .trim()
                      .split("\n")[0]
                      .slice(0, 100),
                  body,
                  sources,
                  updatedAt: Date.now(),
                })
              }
            >
              Save {m.quiz ? "quiz" : "guide"}
            </button>
          ))}
        {!m.quiz && (
          <>
            <button
              type="button"
              onClick={() =>
                follow("Show me a worked example using the same concept.")
              }
            >
              Show example
            </button>
            <button
              type="button"
              onClick={() =>
                follow(
                  "Check my understanding with one question. Wait for my answer.",
                )
              }
            >
              Check understanding
            </button>
          </>
        )}
      </div>
      {library && <small>{library.status}</small>}
      {m.citations?.some((c) => c.excerpt) ? (
        <details className={styles.passages}>
          <summary>Inspect cited passages</summary>
          {m.citations.map((c) => (
            <blockquote key={c.id}>
              <a target="_blank" rel="noreferrer" href={c.href}>
                {c.id} · {c.label}
              </a>
              <p>{c.excerpt}</p>
            </blockquote>
          ))}
        </details>
      ) : !m.quiz && library ? (
        <small>
          No linked course passage. Verify factual claims in Materials.
        </small>
      ) : null}
    </section>
  );
}
