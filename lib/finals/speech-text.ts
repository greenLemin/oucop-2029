export const SPEECH_RATES = [0.85, 1, 1.25, 1.5] as const;
export type SpeechRate = (typeof SPEECH_RATES)[number];
export const DEFAULT_SPEECH_RATE: SpeechRate = 1;
export const DEFAULT_AUTO_READ = false;

const RATE_STORAGE_KEY = "oucop-finals-speech-rate";
const AUTO_READ_STORAGE_KEY = "oucop-finals-speech-auto-read";
const RATE_CHANGE_EVENT = "oucop:speech-rate-change";
const AUTO_READ_CHANGE_EVENT = "oucop:speech-auto-read-change";

const DEFAULT_MAX_CHUNK_CHARS = 220;

export function isSpeechRate(value: unknown): value is SpeechRate {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    (SPEECH_RATES as readonly number[]).includes(value)
  );
}

export function formatSpeechRate(rate: SpeechRate): string {
  return `${rate}x`;
}

export function loadSpeechRate(): SpeechRate {
  if (typeof window === "undefined") return DEFAULT_SPEECH_RATE;
  try {
    const raw = window.localStorage.getItem(RATE_STORAGE_KEY);
    if (!raw) return DEFAULT_SPEECH_RATE;
    const parsed = Number.parseFloat(raw);
    return isSpeechRate(parsed) ? parsed : DEFAULT_SPEECH_RATE;
  } catch {
    return DEFAULT_SPEECH_RATE;
  }
}

export function saveSpeechRate(rate: SpeechRate): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RATE_STORAGE_KEY, String(rate));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  window.dispatchEvent(new Event(RATE_CHANGE_EVENT));
}

export function subscribeSpeechRate(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === RATE_STORAGE_KEY || event.key === null) onStoreChange();
  };
  window.addEventListener(RATE_CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(RATE_CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function loadAutoRead(): boolean {
  if (typeof window === "undefined") return DEFAULT_AUTO_READ;
  try {
    const raw = window.localStorage.getItem(AUTO_READ_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return DEFAULT_AUTO_READ;
  } catch {
    return DEFAULT_AUTO_READ;
  }
}

export function saveAutoRead(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(AUTO_READ_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  window.dispatchEvent(new Event(AUTO_READ_CHANGE_EVENT));
}

export function subscribeAutoRead(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === AUTO_READ_STORAGE_KEY || event.key === null) onStoreChange();
  };
  window.addEventListener(AUTO_READ_CHANGE_EVENT, onStoreChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(AUTO_READ_CHANGE_EVENT, onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * Strips markdown syntax, citation markers, and excess whitespace so
 * browser speech synthesis reads drug names, prompts, and guides naturally.
 */
export function stripMarkdownForSpeech(input: string): string {
  if (!input) return "";

  let text = input.replace(/\r\n?/g, "\n");

  // Remove fenced code block delimiters while keeping inner text.
  text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, " $1 ");
  text = text.replace(/```/g, " ");

  // Replace markdown images with alt text and links with link label.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, " $1 ");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  // Remove reference-style link definitions: [id]: https://...
  text = text.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, " ");

  // Remove citation markers such as [S1], [S2, S3], [1], [^1], [cite: ...].
  text = text.replace(/\[(?:\^?\d+|S\d+(?:\s*,\s*S?\d+)*|cite:[^\]]+)\]/gi, "");

  // Remove horizontal rules and markdown table separator rows.
  text = text.replace(/^\s*(?:[-*_]\s*){3,}$/gm, " ");
  text = text.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, " ");

  // Strip table pipes so cells flow cleanly.
  text = text.replace(/\|/g, " ");

  // Strip heading markers, blockquotes, and list bullets/numbers at line starts.
  text = text.replace(/^\s*#{1,6}\s+/gm, "");
  text = text.replace(/^\s*(?:>\s*)+/gm, "");
  text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "");

  // Unwrap inline code and math delimiters.
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, " $1 ");
  text = text.replace(/\$([^$\n]+)\$/g, "$1");

  // Unwrap bold, italic, and strikethrough markers while keeping drug hyphens intact.
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/\*([^*\n]+)\*/g, "$1");
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");

  // Strip any stray HTML tags.
  text = text.replace(/<[^>]+>/g, " ");

  // Clean up spacing around punctuation left behind by stripped citations.
  text = text.replace(/\s+([.,;:!?])/g, "$1");
  text = text.replace(/\(\s*\)/g, "");
  text = text.replace(/\s+/g, " ").trim();

  return text;
}

function splitLongSegment(segment: string, maxChars: number): string[] {
  const trimmed = segment.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  // Try splitting on clause punctuation first, then words.
  const parts = trimmed.split(/(?<=[,;:])\s+/);
  if (parts.length > 1) {
    const grouped: string[] = [];
    let current = "";
    for (const part of parts) {
      if (part.length > maxChars) {
        if (current) {
          grouped.push(current);
          current = "";
        }
        grouped.push(...splitByWords(part, maxChars));
        continue;
      }
      const candidate = current ? `${current} ${part}` : part;
      if (candidate.length <= maxChars) {
        current = candidate;
      } else {
        if (current) grouped.push(current);
        current = part;
      }
    }
    if (current) grouped.push(current);
    return grouped;
  }

  return splitByWords(trimmed, maxChars);
}

function splitByWords(segment: string, maxChars: number): string[] {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = "";

  for (const word of words) {
    if (!current) {
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxChars) {
          chunks.push(word.slice(i, i + maxChars));
        }
      }
      continue;
    }

    const candidate = `${current} ${word}`;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      chunks.push(current);
      if (word.length <= maxChars) {
        current = word;
      } else {
        current = "";
        for (let i = 0; i < word.length; i += maxChars) {
          chunks.push(word.slice(i, i + maxChars));
        }
      }
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

/**
 * Splits speech text into sentence-aligned chunks so browser speechSynthesis
 * does not stall on long study guides.
 */
export function chunkSpeechText(
  input: string,
  maxChars = DEFAULT_MAX_CHUNK_CHARS,
): string[] {
  const cleaned = input.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];

  const limit = Math.max(20, Math.floor(maxChars));
  if (cleaned.length <= limit) return [cleaned];

  const sentences = cleaned
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";

  for (const sentence of sentences) {
    if (sentence.length > limit) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      chunks.push(...splitLongSegment(sentence, limit));
      continue;
    }

    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length <= limit) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      current = sentence;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}
