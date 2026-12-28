const COMPOSER_MAX_HEIGHT_PX = 200;

export { COMPOSER_MAX_HEIGHT_PX };

/** Clipboard image items only — plain text paste stays native. */
export function imageFilesFromDataTransfer(
  dt: DataTransfer | null | undefined,
): File[] {
  if (!dt) return [];
  const out: File[] = [];
  if (dt.items?.length) {
    for (const item of dt.items) {
      if (item.kind !== "file") continue;
      const type = item.type;
      if (type && !type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file?.size) out.push(file);
    }
  }
  if (!out.length && dt.files?.length) {
    for (const file of dt.files) {
      if (file.type.startsWith("image/") && file.size) out.push(file);
    }
  }
  return out;
}

/** Office and spreadsheet copies carry a rendered image beside the text.
 * Prefer that text unless it is only the copied file's name. */
export function pastedFiles(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  const files = filesFromDataTransfer(dt);
  const candidates = files.length ? files : imageFilesFromDataTransfer(dt);
  if (!candidates.length) return [];
  const text = dt.getData?.("text/plain")?.trim() ?? "";
  if (!text || candidates.some((file) => text === file.name)) return candidates;
  return [];
}

export function filesFromDataTransfer(
  dt: DataTransfer | null | undefined,
): File[] {
  if (!dt?.files?.length) return [];
  return Array.from(dt.files).filter((file) => file.size > 0);
}

export function shouldComposerSendOnEnter(
  key: string,
  shiftKey: boolean,
  composing: boolean,
  isComposingEvent: boolean,
  keyCode?: number,
): boolean {
  if (key !== "Enter" || shiftKey) return false;
  if (composing || isComposingEvent) return false;
  if (keyCode === 229) return false;
  return true;
}

export function dataTransferHasFiles(dt: DataTransfer): boolean {
  return [...dt.types].includes("Files");
}