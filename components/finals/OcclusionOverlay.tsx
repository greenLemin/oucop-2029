"use client";

import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { OcclusionMask } from "@/lib/finals/study-items";
import {
  MAX_OCCLUSION_MASKS,
  clampMaskGeometry,
  moveOcclusionMask,
  normalizeRectFromPoints,
  resizeOcclusionMask,
} from "@/lib/finals/occlusion";
import styles from "./OcclusionOverlay.module.css";

type ReviewProps = {
  mode: "review";
  masks: readonly OcclusionMask[];
  activeMaskId: string;
  revealed: boolean;
};

type EditProps = {
  mode: "edit";
  masks: readonly OcclusionMask[];
  selectedMaskId: string | null;
  onSelectMask: (id: string | null) => void;
  onAddMask: (rect: Pick<OcclusionMask, "x" | "y" | "w" | "h">) => void;
  onUpdateMask: (id: string, next: OcclusionMask) => void;
  onDeleteMask: (id: string) => void;
};

export type OcclusionOverlayProps = ReviewProps | EditProps;

type DragInteraction =
  | {
      kind: "draw";
      pointerId: number;
      startX: number;
      startY: number;
      currentX: number;
      currentY: number;
      width: number;
      height: number;
    }
  | {
      kind: "move";
      pointerId: number;
      maskId: string;
      startClientX: number;
      startClientY: number;
      origin: OcclusionMask;
    }
  | {
      kind: "resize";
      pointerId: number;
      maskId: string;
      startClientX: number;
      startClientY: number;
      origin: OcclusionMask;
    };

function maskStyle(rect: Pick<OcclusionMask, "x" | "y" | "w" | "h">) {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.w * 100}%`,
    height: `${rect.h * 100}%`,
  };
}

export function OcclusionOverlay(props: OcclusionOverlayProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragInteraction | null>(null);

  if (props.mode === "review") {
    const { masks, activeMaskId, revealed } = props;
    return (
      <div
        className={`${styles.overlay} ${styles.overlayReview}`}
        data-occlusion-overlay="review"
        aria-label={
          revealed
            ? `Slide occlusion overlay, target mask revealed (${masks.length} total)`
            : `Slide occlusion overlay, ${masks.length} masked ${masks.length === 1 ? "region" : "regions"}`
        }
      >
        {masks.map((mask, index) => {
          const isTarget = mask.id === activeMaskId;
          const isTargetRevealed = isTarget && revealed;
          const maskClass = isTargetRevealed
            ? styles.maskTargetRevealed
            : isTarget
              ? styles.maskTarget
              : styles.maskSibling;
          const badgeClass = isTargetRevealed
            ? styles.badgeRevealed
            : isTarget
              ? styles.badgeTarget
              : styles.badgeSibling;
          return (
            <div
              key={mask.id}
              className={`${styles.mask} ${maskClass}`}
              style={maskStyle(mask)}
              data-mask-id={mask.id}
              data-mask-target={isTarget ? "true" : "false"}
              data-mask-revealed={isTargetRevealed ? "true" : "false"}
            >
              {isTarget && !revealed && <span className={styles.targetTag}>Target</span>}
              <span className={`${styles.badge} ${badgeClass}`}>{index + 1}</span>
            </div>
          );
        })}
      </div>
    );
  }

  const { masks, selectedMaskId, onSelectMask, onAddMask, onUpdateMask, onDeleteMask } = props;

  const getRelativePoint = (clientX: number, clientY: number) => {
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
      width: rect.width,
      height: rect.height,
    };
  };

  const handleSurfacePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (masks.length >= MAX_OCCLUSION_MASKS) return;
    const pt = getRelativePoint(event.clientX, event.clientY);
    if (!pt) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    onSelectMask(null);
    setDrag({
      kind: "draw",
      pointerId: event.pointerId,
      startX: pt.x,
      startY: pt.y,
      currentX: pt.x,
      currentY: pt.y,
      width: pt.width,
      height: pt.height,
    });
  };

  const handleMaskPointerDown = (event: ReactPointerEvent<HTMLDivElement>, mask: OcclusionMask) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    onSelectMask(mask.id);
    overlayRef.current?.setPointerCapture(event.pointerId);
    setDrag({
      kind: "move",
      pointerId: event.pointerId,
      maskId: mask.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      origin: mask,
    });
  };

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLSpanElement>, mask: OcclusionMask) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    onSelectMask(mask.id);
    overlayRef.current?.setPointerCapture(event.pointerId);
    setDrag({
      kind: "resize",
      pointerId: event.pointerId,
      maskId: mask.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      origin: mask,
    });
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rect = overlayRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    if (drag.kind === "draw") {
      setDrag({
        ...drag,
        currentX: event.clientX - rect.left,
        currentY: event.clientY - rect.top,
        width: rect.width,
        height: rect.height,
      });
      return;
    }

    const dx = (event.clientX - drag.startClientX) / rect.width;
    const dy = (event.clientY - drag.startClientY) / rect.height;
    if (drag.kind === "move") {
      onUpdateMask(drag.maskId, moveOcclusionMask(drag.origin, dx, dy));
    } else if (drag.kind === "resize") {
      onUpdateMask(drag.maskId, resizeOcclusionMask(drag.origin, dx, dy));
    }
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.kind === "draw") {
      const rect = overlayRef.current?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const normalized = normalizeRectFromPoints(
          drag.startX,
          drag.startY,
          drag.currentX,
          drag.currentY,
          rect.width,
          rect.height,
        );
        if (normalized) {
          onAddMask(normalized);
        }
      }
    }
    setDrag(null);
  };

  const handleMaskKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, mask: OcclusionMask) => {
    const step = event.altKey ? 0.01 : 0.02;
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      event.stopPropagation();
      onDeleteMask(mask.id);
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      onUpdateMask(mask.id, event.shiftKey ? resizeOcclusionMask(mask, -step, 0) : moveOcclusionMask(mask, -step, 0));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      onUpdateMask(mask.id, event.shiftKey ? resizeOcclusionMask(mask, step, 0) : moveOcclusionMask(mask, step, 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      onUpdateMask(mask.id, event.shiftKey ? resizeOcclusionMask(mask, 0, -step) : moveOcclusionMask(mask, 0, -step));
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      onUpdateMask(mask.id, event.shiftKey ? resizeOcclusionMask(mask, 0, step) : moveOcclusionMask(mask, 0, step));
    }
  };

  const draftRect = (() => {
    if (!drag || drag.kind !== "draw") return null;
    if (drag.width <= 0 || drag.height <= 0) return null;
    const x1 = Math.max(0, Math.min(drag.width, drag.startX)) / drag.width;
    const y1 = Math.max(0, Math.min(drag.height, drag.startY)) / drag.height;
    const x2 = Math.max(0, Math.min(drag.width, drag.currentX)) / drag.width;
    const y2 = Math.max(0, Math.min(drag.height, drag.currentY)) / drag.height;
    return clampMaskGeometry(
      {
        x: Math.min(x1, x2),
        y: Math.min(y1, y2),
        w: Math.max(0.005, Math.abs(x2 - x1)),
        h: Math.max(0.005, Math.abs(y2 - y1)),
      },
      0.005,
    );
  })();

  return (
    <div
      ref={overlayRef}
      className={`${styles.overlay} ${styles.overlayEdit}`}
      data-occlusion-overlay="edit"
      role="region"
      aria-label="Draw occlusion masks on slide. Drag to draw a rectangle, or use Add mask for keyboard authoring."
      onPointerDown={handleSurfacePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
    >
      {masks.map((mask, index) => {
        const isSelected = mask.id === selectedMaskId;
        return (
          <div
            key={mask.id}
            role="button"
            tabIndex={0}
            className={`${styles.mask} ${styles.maskEditable} ${isSelected ? styles.maskSelected : ""}`}
            style={maskStyle(mask)}
            data-mask-id={mask.id}
            aria-pressed={isSelected}
            aria-label={`Mask ${index + 1}${mask.label ? `, ${mask.label}` : ""}. Use arrow keys to move, Shift plus arrow keys to resize, Delete to remove.`}
            onPointerDown={(event) => handleMaskPointerDown(event, mask)}
            onFocus={() => onSelectMask(mask.id)}
            onKeyDown={(event) => handleMaskKeyDown(event, mask)}
          >
            {isSelected && <span className={styles.targetTag}>Mask</span>}
            <span className={`${styles.badge} ${isSelected ? styles.badgeTarget : styles.badgeSibling}`}>
              {index + 1}
            </span>
            {isSelected && (
              <span
                className={styles.resizeHandle}
                aria-hidden="true"
                onPointerDown={(event) => handleResizePointerDown(event, mask)}
              />
            )}
          </div>
        );
      })}
      {draftRect && (
        <div
          className={`${styles.mask} ${styles.maskDraft}`}
          style={maskStyle(draftRect)}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
