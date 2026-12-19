"use client";

import { useState } from "react";
import { Check, ChevronDown, Copy, FileText } from "lucide-react";
import { sourceLink } from "@/lib/finals/links";
import type { Source, TutorMessage } from "@/lib/finals/types";
import { useCitationDrawer } from "./citation-drawer-context";
import {
  cleanSourceLabel,
  formatCitationLabel,
  sanitizeDisplaySnippet,
} from "./Shared";
import styles from "./AskResponse.module.css";

function displaySourceLabel(source: Source): string {
  return formatCitationLabel(source.label, source.page);
}

const generalAnswer =
  "General knowledge — this answer isn’t supported by the course materials.";
const generalSection =
  "General knowledge — this section isn’t supported by the course materials.";

export function AskResponse({
  course,
  message,
}: {
  course: string;
  message: TutorMessage;
}) {
  const { openCitation } = useCitationDrawer();
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const canCopy =
    message.text && message.status !== "unavailable" && !message.items?.length;
  const citations = message.citations ?? [];
  const used = new Map<
    string,
    { source: Source; number: number; excerpts: Set<string> }
  >();
  const blocks = message.blocks?.length
    ? message.blocks.map((block) => ({
        text: block.text,
        basis: block.basis,
        references: block.citations.flatMap((reference) => {
          const citation = citations.find(
            (item) =>
              item.id === reference.id && item.quote === reference.quote,
          );
          return citation ? [citation] : [];
        }),
      }))
    : [{ text: message.text, basis: message.basis, references: citations }];
  const rendered = blocks.map(({ text, basis, references }) => {
    const pages = new Set<NonNullable<ReturnType<typeof used.get>>>();
    for (const citation of references) {
      const key = citation.source.documentId + ":" + citation.source.page;
      const page = used.get(key) ?? {
        source: citation.source,
        number: used.size + 1,
        excerpts: new Set<string>(),
      };
      if (citation.quote || citation.text)
        page.excerpts.add(citation.quote ?? citation.text);
      used.set(key, page);
      pages.add(page);
    }
    return { text, basis, pages: [...pages] };
  });

  async function copyAnswer() {
    const sections = rendered.map(({ text, basis, pages }) =>
      [
        basis === "general" && message.basis !== "general"
          ? generalSection
          : "",
        [text, pages.map(({ number }) => "[" + number + "]").join(" ")]
          .filter(Boolean)
          .join(" "),
      ]
        .filter(Boolean)
        .join("\n"),
    );
    if (message.basis === "general") sections.unshift(generalAnswer);
    if (message.unanswered)
      sections.push("Evidence gap. " + message.unanswered);
    if (used.size)
      sections.push(
        [...used.values()]
          .map(
            ({ source, number }) =>
              `[${number}] ${displaySourceLabel(source)} · ${new URL(sourceLink(course, source), window.location.href).href}`,
          )
          .join("\n"),
      );
    try {
      await navigator.clipboard.writeText(sections.join("\n\n"));
      setCopy("copied");
      window.setTimeout(() => setCopy("idle"), 2000);
    } catch {
      setCopy("failed");
    }
  }

  return (
    <div className={styles.response}>
      {message.basis === "general" && (
        <p className={styles.disclosure}>{generalAnswer}</p>
      )}
      {rendered.map((block, index) => (
        <div key={index}>
          {block.basis === "general" && message.basis !== "general" && (
            <p className={styles.disclosure}>{generalSection}</p>
          )}
          <p className={styles.text}>
            {block.text}
            {block.pages.map(({ source, number }) => {
              const label = displaySourceLabel(source);
              return (
                <span key={number}>
                  {" "}
                  <button
                    type="button"
                    className={styles.citation}
                    aria-label={`Source ${number}: ${label}`}
                    onClick={(event) =>
                      openCitation(
                        {
                          course,
                          documentId: source.documentId,
                          page: source.page,
                          label: cleanSourceLabel(source.label) || label,
                        },
                        event.currentTarget,
                      )
                    }
                  >
                    {label}
                  </button>
                </span>
              );
            })}
          </p>
        </div>
      ))}
      {message.unanswered && (
        <p className={styles.gap}>
          <strong>Evidence gap.</strong> {message.unanswered}
        </p>
      )}
      {(used.size > 0 || canCopy) && (
        <div className={styles.actions}>
          {used.size > 0 && (
            <details className={styles.sources}>
              <summary>
                <FileText size={14} aria-hidden="true" />
                <span>Sources ({used.size})</span>
                <ChevronDown
                  size={14}
                  className={styles.sourcesChevron}
                  aria-hidden="true"
                />
              </summary>
              <ol>
                {[...used.values()].map(({ source, number, excerpts }) => (
                  <li key={number}>
                    <button
                      type="button"
                      className={styles.sourceLinkBtn}
                      onClick={(event) =>
                        openCitation(
                          {
                            course,
                            documentId: source.documentId,
                            page: source.page,
                            label:
                              cleanSourceLabel(source.label) ||
                              displaySourceLabel(source),
                          },
                          event.currentTarget,
                        )
                      }
                    >
                      {displaySourceLabel(source)}
                    </button>
                    {[...excerpts].map((excerpt) => (
                      <blockquote key={excerpt}>
                        {sanitizeDisplaySnippet(excerpt)}
                      </blockquote>
                    ))}
                  </li>
                ))}
              </ol>
            </details>
          )}
          {canCopy && (
            <button
              type="button"
              className={styles.copyBtn}
              onClick={() => void copyAnswer()}
              aria-label={copy === "copied" ? "Answer copied" : "Copy answer"}
              title={copy === "copied" ? "Answer copied" : "Copy answer"}
            >
              {copy === "copied" ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              <span>{copy === "copied" ? "Copied" : "Copy"}</span>
            </button>
          )}
          {copy === "failed" && (
            <span role="status">Couldn’t copy the answer.</span>
          )}
          {copy === "copied" && (
            <span className="sr-only" role="status">
              Answer copied
            </span>
          )}
        </div>
      )}
    </div>
  );
}
