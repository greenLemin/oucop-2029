import { sourceLink } from "./links";
import { DEFAULT_CARD_EASE } from "./study-plan";
import type { OcclusionMask, StudyItem, StudyOcclusion } from "./study-items";

export const MAX_OCCLUSION_MASKS = 20;
export const MIN_OCCLUSION_MASK_SIZE = 0.02;
export const MAX_MASK_LABEL_LENGTH = 200;
export const DEFAULT_OCCLUSION_PROMPT = "Identify the highlighted region on the slide";
const COORD_PRECISION = 10_000;

export function roundCoord(value: number): number {
  return Math.round(value * COORD_PRECISION) / COORD_PRECISION;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function isValidOcclusionMask(mask: OcclusionMask): boolean {
  if (!mask || typeof mask.id !== "string" || !mask.id.trim() || mask.id.length > 80) return false;
  const { x, y, w, h } = mask;
  if (![x, y, w, h].every((n) => typeof n === "number" && Number.isFinite(n))) return false;
  if (x < 0 || x >= 1 || y < 0 || y >= 1) return false;
  if (w <= 0 || w > 1 || h <= 0 || h > 1) return false;
  // Allow tiny floating-point epsilon only up to 1e-9? No, enforce exact <= 1 after rounding.
  if (x + w > 1 || y + h > 1) return false;
  if (mask.label !== undefined && (typeof mask.label !== "string" || mask.label.length > MAX_MASK_LABEL_LENGTH)) {
    return false;
  }
  return true;
}

export function isValidStudyOcclusion(occlusion: StudyOcclusion | undefined): occlusion is StudyOcclusion {
  if (!occlusion) return false;
  if (typeof occlusion.documentId !== "string" || !occlusion.documentId.trim() || occlusion.documentId.length > 200) {
    return false;
  }
  if (!Number.isInteger(occlusion.page) || occlusion.page < 1) return false;
  if (occlusion.mode !== "hide_all_guess_one") return false;
  if (!Array.isArray(occlusion.masks) || occlusion.masks.length < 1 || occlusion.masks.length > MAX_OCCLUSION_MASKS) {
    return false;
  }
  const seenIds = new Set<string>();
  let hasActive = false;
  for (const mask of occlusion.masks) {
    if (!isValidOcclusionMask(mask)) return false;
    if (seenIds.has(mask.id)) return false;
    seenIds.add(mask.id);
    if (mask.id === occlusion.activeMaskId) hasActive = true;
  }
  return hasActive;
}

export function clampMaskGeometry(
  raw: Pick<OcclusionMask, "x" | "y" | "w" | "h">,
  minSize = MIN_OCCLUSION_MASK_SIZE,
): Pick<OcclusionMask, "x" | "y" | "w" | "h"> {
  const safeMin = Math.min(Math.max(minSize, 0.005), 0.5);
  let w = roundCoord(Math.min(1, Math.max(safeMin, Number.isFinite(raw.w) ? raw.w : safeMin)));
  let h = roundCoord(Math.min(1, Math.max(safeMin, Number.isFinite(raw.h) ? raw.h : safeMin)));
  let x = roundCoord(Math.min(Math.max(0, Number.isFinite(raw.x) ? raw.x : 0), Math.max(0, 1 - w)));
  let y = roundCoord(Math.min(Math.max(0, Number.isFinite(raw.y) ? raw.y : 0), Math.max(0, 1 - h)));
  if (x + w > 1) w = roundCoord(Math.max(safeMin, 1 - x));
  if (y + h > 1) h = roundCoord(Math.max(safeMin, 1 - y));
  if (x + w > 1) x = roundCoord(Math.max(0, 1 - w));
  if (y + h > 1) y = roundCoord(Math.max(0, 1 - h));
  return { x, y, w, h };
}

export function normalizeRectFromPoints(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  containerWidth: number,
  containerHeight: number,
): Pick<OcclusionMask, "x" | "y" | "w" | "h"> | null {
  if (!Number.isFinite(containerWidth) || !Number.isFinite(containerHeight) || containerWidth <= 0 || containerHeight <= 0) {
    return null;
  }
  const x1 = clamp01(startX / containerWidth);
  const y1 = clamp01(startY / containerHeight);
  const x2 = clamp01(endX / containerWidth);
  const y2 = clamp01(endY / containerHeight);
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const width = Math.abs(x2 - x1);
  const height = Math.abs(y2 - y1);
  if (width < MIN_OCCLUSION_MASK_SIZE || height < MIN_OCCLUSION_MASK_SIZE) {
    return null;
  }
  return clampMaskGeometry({ x: left, y: top, w: width, h: height });
}

export function moveOcclusionMask(mask: OcclusionMask, dx: number, dy: number): OcclusionMask {
  const geom = clampMaskGeometry({
    x: mask.x + dx,
    y: mask.y + dy,
    w: mask.w,
    h: mask.h,
  });
  return { ...mask, ...geom };
}

export function resizeOcclusionMask(mask: OcclusionMask, dw: number, dh: number): OcclusionMask {
  const maxW = Math.max(MIN_OCCLUSION_MASK_SIZE, roundCoord(1 - mask.x));
  const maxH = Math.max(MIN_OCCLUSION_MASK_SIZE, roundCoord(1 - mask.y));
  const nextW = Math.min(maxW, Math.max(MIN_OCCLUSION_MASK_SIZE, mask.w + dw));
  const nextH = Math.min(maxH, Math.max(MIN_OCCLUSION_MASK_SIZE, mask.h + dh));
  const geom = clampMaskGeometry({
    x: mask.x,
    y: mask.y,
    w: nextW,
    h: nextH,
  });
  return { ...mask, ...geom };
}

export function createDefaultMask(existingCount: number, id?: string): OcclusionMask {
  const offset = (existingCount % 5) * 0.06;
  const geom = clampMaskGeometry({
    x: 0.16 + offset,
    y: 0.18 + offset,
    w: 0.22,
    h: 0.12,
  });
  return {
    id: id ?? `m${existingCount + 1}`,
    ...geom,
  };
}

export function formatSlideSourceLabel(documentTitle: string, page: number): string {
  const cleanTitle = documentTitle.trim() || "Course slide";
  return `${cleanTitle} · p. ${page}`;
}

export function buildOcclusionCards(params: {
  course: string;
  documentId: string;
  documentTitle: string;
  page: number;
  masks: readonly OcclusionMask[];
  prompt?: string;
  note?: string;
  now?: number;
  idFactory?: (index: number) => string;
}): StudyItem[] {
  const now = params.now ?? Date.now();
  const sanitizedMasks: OcclusionMask[] = params.masks
    .slice(0, MAX_OCCLUSION_MASKS)
    .map((mask, index) => {
      const geom = clampMaskGeometry(mask);
      const trimmedLabel = mask.label?.trim().slice(0, MAX_MASK_LABEL_LENGTH);
      return {
        id: mask.id.trim().slice(0, 80) || `m${index + 1}`,
        ...geom,
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
      };
    });

  if (!sanitizedMasks.length) return [];

  const title = params.prompt?.trim() || DEFAULT_OCCLUSION_PROMPT;
  const note = params.note?.trim() || "";
  const sourceLabel = formatSlideSourceLabel(params.documentTitle, params.page);
  const href = sourceLink(params.course, {
    documentId: params.documentId,
    page: params.page,
    label: params.documentTitle,
  });

  return sanitizedMasks.map((targetMask, index) => {
    const id =
      params.idFactory?.(index) ??
      `card:occ:${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${now}-${index}`}`;
    const bodyParts: string[] = [];
    if (targetMask.label) bodyParts.push(targetMask.label);
    if (note && note !== targetMask.label) bodyParts.push(note);

    return {
      id,
      kind: "card",
      title,
      body: bodyParts.join("\n\n"),
      sources: [{ label: sourceLabel, href }],
      occlusion: {
        documentId: params.documentId,
        page: params.page,
        mode: "hide_all_guess_one",
        activeMaskId: targetMask.id,
        masks: sanitizedMasks.map((m) => ({ ...m })),
      },
      streak: 0,
      ease: DEFAULT_CARD_EASE,
      intervalDays: 0,
      lapses: 0,
      dueAt: now,
      updatedAt: now + index,
    };
  });
}

export function getActiveMaskInfo(occlusion: StudyOcclusion): {
  mask: OcclusionMask | undefined;
  index: number;
  total: number;
} {
  const index = occlusion.masks.findIndex((m) => m.id === occlusion.activeMaskId);
  return {
    mask: index >= 0 ? occlusion.masks[index] : undefined,
    index: index >= 0 ? index + 1 : 1,
    total: occlusion.masks.length,
  };
}

export function formatOcclusionCardFront(card: StudyItem): string {
  const trimmedTitle = card.title.trim();
  if (trimmedTitle) return trimmedTitle;
  const occ = card.occlusion;
  if (!occ) return "";
  const sourceLabel = card.sources?.[0]?.label?.trim() || `${occ.documentId} · p. ${occ.page}`;
  return `Slide occlusion (${sourceLabel})`;
}

export function formatOcclusionCardBack(card: StudyItem): string {
  const occ = card.occlusion;
  const trimmedBody = card.body.trim();
  if (!occ) return trimmedBody;
  const { mask, index, total } = getActiveMaskInfo(occ);
  const label = mask?.label?.trim() || "";
  if (label && trimmedBody) {
    if (trimmedBody === label || trimmedBody.startsWith(`${label}\n`)) {
      return trimmedBody;
    }
    return `${label}\n${trimmedBody}`;
  }
  if (trimmedBody) return trimmedBody;
  if (label) return label;
  const sourceLabel = card.sources?.[0]?.label?.trim() || `${occ.documentId} · p. ${occ.page}`;
  return `Slide occlusion · Mask ${index} of ${total} (${sourceLabel})`;
}
