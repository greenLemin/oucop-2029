"use client";

import { useCallback, useId, useState } from "react";
import { ChevronLeft, ChevronRight, Plus, RotateCw, Trash2 } from "lucide-react";
import type { DocumentSummary } from "@/lib/finals/types";
import type { OcclusionMask, StudyItem } from "@/lib/finals/study-items";
import {
  DEFAULT_OCCLUSION_PROMPT,
  MAX_MASK_LABEL_LENGTH,
  MAX_OCCLUSION_MASKS,
  buildOcclusionCards,
  createDefaultMask,
  moveOcclusionMask,
  resizeOcclusionMask,
} from "@/lib/finals/occlusion";
import { clampPageNumber } from "@/lib/finals/citation-navigation";
import { sourceLink } from "@/lib/finals/links";
import { PdfPageCanvas } from "./PdfPageCanvas";
import { OcclusionOverlay } from "./OcclusionOverlay";
import styles from "./OcclusionComposer.module.css";

type Props = {
  course: string;
  documents?: readonly DocumentSummary[];
  fixedSlide?: {
    documentId: string;
    documentTitle: string;
    page: number;
    totalPages?: number | null;
  };
  saveDisabled?: boolean;
  onSaveCards: (cards: StudyItem[]) => void;
  onCancel: () => void;
};

export function OcclusionComposer({
  course,
  documents = [],
  fixedSlide,
  saveDisabled = false,
  onSaveCards,
  onCancel,
}: Props) {
  const idPrefix = useId();
  const initialDoc = fixedSlide
    ? { id: fixedSlide.documentId, title: fixedSlide.documentTitle, pages: fixedSlide.totalPages ?? 1 }
    : documents[0]
      ? { id: documents[0].id, title: documents[0].title, pages: documents[0].pages }
      : null;

  const [selectedDocId, setSelectedDocId] = useState(initialDoc?.id ?? "");
  const [page, setPage] = useState(fixedSlide?.page ?? 1);
  const [zoom, setZoom] = useState(100);
  const [totalPages, setTotalPages] = useState<number | null>(initialDoc?.pages ?? null);
  const [retryToken, setRetryToken] = useState(0);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [masks, setMasks] = useState<OcclusionMask[]>([]);
  const [selectedMaskId, setSelectedMaskId] = useState<string | null>(null);
  const [nextMaskNum, setNextMaskNum] = useState(1);
  const [prompt, setPrompt] = useState("");
  const [note, setNote] = useState("");

  const activeDocId = fixedSlide ? fixedSlide.documentId : selectedDocId;
  const matchedDoc = documents.find((doc) => doc.id === activeDocId);
  const activeDocTitle = fixedSlide?.documentTitle ?? matchedDoc?.title ?? "Course slide";
  const activePage = fixedSlide ? fixedSlide.page : page;
  const resolvedTotalPages = fixedSlide?.totalPages ?? totalPages ?? matchedDoc?.pages ?? null;

  const pdfUrl = activeDocId
    ? sourceLink(course, {
        documentId: activeDocId,
        page: null,
        label: activeDocTitle,
      })
    : "";

  const handleTotalPages = useCallback((total: number) => {
    if (Number.isInteger(total) && total > 0) {
      setTotalPages(total);
    }
  }, []);

  const handleLoadError = useCallback((error: { message: string }) => {
    setPdfError(error.message || "Could not load this course PDF.");
  }, []);

  const handleDocChange = (nextDocId: string) => {
    const nextDoc = documents.find((doc) => doc.id === nextDocId);
    setSelectedDocId(nextDocId);
    setPage(1);
    setTotalPages(nextDoc?.pages ?? null);
    setPdfError(null);
    setMasks([]);
    setSelectedMaskId(null);
  };

  const handlePageChange = (nextPage: number) => {
    const clamped = clampPageNumber(nextPage, resolvedTotalPages);
    setPage(clamped);
    setMasks([]);
    setSelectedMaskId(null);
  };

  const handleAddDrawnMask = (rect: Pick<OcclusionMask, "x" | "y" | "w" | "h">) => {
    if (masks.length >= MAX_OCCLUSION_MASKS) return;
    const id = `m${nextMaskNum}`;
    setNextMaskNum((n) => n + 1);
    setMasks((prev) => [...prev, { id, ...rect }]);
    setSelectedMaskId(id);
  };

  const handleAddKeyboardMask = () => {
    if (masks.length >= MAX_OCCLUSION_MASKS) return;
    const id = `m${nextMaskNum}`;
    setNextMaskNum((n) => n + 1);
    const created = createDefaultMask(masks.length, id);
    setMasks((prev) => [...prev, created]);
    setSelectedMaskId(id);
  };

  const handleUpdateMask = (id: string, next: OcclusionMask) => {
    setMasks((prev) => prev.map((m) => (m.id === id ? next : m)));
  };

  const handleDeleteMask = (id: string) => {
    setMasks((prev) => prev.filter((m) => m.id !== id));
    setSelectedMaskId((prev) => (prev === id ? null : prev));
  };

  const handleSave = () => {
    if (!activeDocId || masks.length === 0 || saveDisabled) return;
    const cards = buildOcclusionCards({
      course,
      documentId: activeDocId,
      documentTitle: activeDocTitle,
      page: activePage,
      masks,
      prompt: prompt.trim() || DEFAULT_OCCLUSION_PROMPT,
      note: note.trim(),
    });
    if (cards.length > 0) {
      onSaveCards(cards);
    }
  };

  if (!activeDocId) {
    return (
      <div className={styles.composer} data-occlusion-composer="true">
        <p className={styles.hint}>
          No course PDF slides are indexed for this course yet. Switch to Text card to create a plain flashcard.
        </p>
        <div className={styles.footerActions}>
          <button type="button" className={styles.toolBtn} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={styles.composer}
      data-occlusion-composer="true"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      {!fixedSlide && documents.length > 0 && (
        <div className={styles.controlsRow}>
          <label className={styles.docField} htmlFor={`${idPrefix}-doc`}>
            Course PDF
            <select
              id={`${idPrefix}-doc`}
              className={styles.docSelect}
              value={activeDocId}
              onChange={(event) => handleDocChange(event.target.value)}
            >
              {documents.map((doc) => (
                <option key={doc.id} value={doc.id}>
                  {doc.title} ({doc.pages} {doc.pages === 1 ? "page" : "pages"})
                </option>
              ))}
            </select>
          </label>
          <div className={styles.pageControls} role="group" aria-label="Slide page navigation">
            <button
              type="button"
              className={styles.toolBtn}
              disabled={activePage <= 1}
              aria-label="Previous slide page"
              onClick={() => handlePageChange(activePage - 1)}
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <label htmlFor={`${idPrefix}-page`} className="sr-only">
              Slide page number
            </label>
            <input
              id={`${idPrefix}-page`}
              type="number"
              min={1}
              max={resolvedTotalPages ?? undefined}
              value={activePage}
              className={styles.pageInput}
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                if (Number.isInteger(parsed) && parsed >= 1) {
                  handlePageChange(parsed);
                }
              }}
            />
            {resolvedTotalPages !== null && (
              <span className={styles.pageTotal}>of {resolvedTotalPages}</span>
            )}
            <button
              type="button"
              className={styles.toolBtn}
              disabled={resolvedTotalPages !== null && activePage >= resolvedTotalPages}
              aria-label="Next slide page"
              onClick={() => handlePageChange(activePage + 1)}
            >
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      <div className={styles.stageToolbar}>
        <p className={styles.hint}>
          Drag on the slide to add masks ({masks.length}/{MAX_OCCLUSION_MASKS}). Each mask creates one review card.
        </p>
        <div className={styles.stageActions}>
          <button
            type="button"
            className={styles.toolBtn}
            disabled={masks.length >= MAX_OCCLUSION_MASKS}
            onClick={handleAddKeyboardMask}
          >
            <Plus size={16} aria-hidden="true" />
            <span>Add mask</span>
          </button>
          {!fixedSlide && (
            <>
              <button
                type="button"
                className={styles.toolBtn}
                disabled={zoom <= 70}
                aria-label="Zoom out slide"
                onClick={() => setZoom((z) => Math.max(70, z - 15))}
              >
                −
              </button>
              <span className={styles.pageTotal}>{zoom}%</span>
              <button
                type="button"
                className={styles.toolBtn}
                disabled={zoom >= 160}
                aria-label="Zoom in slide"
                onClick={() => setZoom((z) => Math.min(160, z + 15))}
              >
                +
              </button>
            </>
          )}
        </div>
      </div>

      {pdfError ? (
        <div className={styles.pdfError} role="alert">
          <span>{pdfError}</span>
          <button
            type="button"
            className={styles.toolBtn}
            onClick={() => {
              setPdfError(null);
              setRetryToken((t) => t + 1);
            }}
          >
            <RotateCw size={14} aria-hidden="true" />
            <span>Retry PDF</span>
          </button>
        </div>
      ) : (
        <div className={styles.canvasStage}>
          <PdfPageCanvas
            pdfUrl={pdfUrl}
            page={activePage}
            zoom={zoom}
            retryToken={retryToken}
            documentTitle={activeDocTitle}
            totalPages={resolvedTotalPages}
            onTotalPages={handleTotalPages}
            onLoadError={handleLoadError}
            overlay={
              <OcclusionOverlay
                mode="edit"
                masks={masks}
                selectedMaskId={selectedMaskId}
                onSelectMask={setSelectedMaskId}
                onAddMask={handleAddDrawnMask}
                onUpdateMask={handleUpdateMask}
                onDeleteMask={handleDeleteMask}
              />
            }
          />
        </div>
      )}

      {masks.length > 0 && (
        <div className={styles.maskList} role="list" aria-label="Drawn occlusion masks">
          {masks.map((mask, index) => {
            const isSelected = mask.id === selectedMaskId;
            return (
              <div
                key={mask.id}
                role="listitem"
                className={`${styles.maskRow} ${isSelected ? styles.maskRowSelected : ""}`}
              >
                <span className={`${styles.maskBadge} ${isSelected ? styles.maskBadgeSelected : ""}`}>
                  {index + 1}
                </span>
                <label htmlFor={`${idPrefix}-mask-${mask.id}`} className="sr-only">
                  Optional answer label for mask {index + 1}
                </label>
                <input
                  id={`${idPrefix}-mask-${mask.id}`}
                  type="text"
                  maxLength={MAX_MASK_LABEL_LENGTH}
                  className={styles.maskLabelInput}
                  value={mask.label ?? ""}
                  placeholder={`Optional label for mask ${index + 1}`}
                  onFocus={() => setSelectedMaskId(mask.id)}
                  onChange={(event) =>
                    handleUpdateMask(mask.id, { ...mask, label: event.target.value })
                  }
                />
                <div className={styles.maskNudgeGroup} role="group" aria-label={`Adjust mask ${index + 1}`}>
                  <button
                    type="button"
                    className={styles.toolBtn}
                    aria-label={`Move mask ${index + 1} left`}
                    onClick={() => handleUpdateMask(mask.id, moveOcclusionMask(mask, -0.02, 0))}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    className={styles.toolBtn}
                    aria-label={`Move mask ${index + 1} right`}
                    onClick={() => handleUpdateMask(mask.id, moveOcclusionMask(mask, 0.02, 0))}
                  >
                    →
                  </button>
                  <button
                    type="button"
                    className={styles.toolBtn}
                    aria-label={`Move mask ${index + 1} up`}
                    onClick={() => handleUpdateMask(mask.id, moveOcclusionMask(mask, 0, -0.02))}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className={styles.toolBtn}
                    aria-label={`Move mask ${index + 1} down`}
                    onClick={() => handleUpdateMask(mask.id, moveOcclusionMask(mask, 0, 0.02))}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className={styles.toolBtn}
                    aria-label={`Widen mask ${index + 1}`}
                    onClick={() => handleUpdateMask(mask.id, resizeOcclusionMask(mask, 0.03, 0))}
                  >
                    W+
                  </button>
                  <button
                    type="button"
                    className={styles.toolBtn}
                    aria-label={`Taller mask ${index + 1}`}
                    onClick={() => handleUpdateMask(mask.id, resizeOcclusionMask(mask, 0, 0.03))}
                  >
                    H+
                  </button>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.toolBtnDanger}`}
                    aria-label={`Delete mask ${index + 1}`}
                    onClick={() => handleDeleteMask(mask.id)}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className={styles.fieldsGrid}>
        <label className={styles.field} htmlFor={`${idPrefix}-prompt`}>
          Prompt (optional)
          <input
            id={`${idPrefix}-prompt`}
            type="text"
            className={styles.textInput}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={DEFAULT_OCCLUSION_PROMPT}
          />
        </label>
        <label className={styles.field} htmlFor={`${idPrefix}-note`}>
          Note shown on reveal (optional)
          <textarea
            id={`${idPrefix}-note`}
            rows={2}
            className={styles.noteInput}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Optional mechanism, clinical pearl, or memory cue"
          />
        </label>
      </div>

      <div className={styles.footerActions}>
        <button
          type="button"
          className={styles.primaryBtn}
          disabled={saveDisabled || masks.length === 0}
          onClick={handleSave}
        >
          {masks.length <= 1
            ? "Save occlusion cards"
            : `Save ${masks.length} occlusion cards`}
        </button>
        <button type="button" className={styles.toolBtn} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
