/**
 * Shared Private Use Area (PUA) symbol-to-Unicode normalization for extracted
 * lecture slides (Symbol, MT Extra, and Wingdings fonts).
 */
export const PUA_SYMBOL_MAP: Readonly<Record<string, string>> = {
  // Arrows (Symbol & Wingdings)
  "\uF0AC": "←",
  "\uF0AD": "↑",
  "\uF0AE": "→",
  "\uF0AF": "↓",
  "\uF0DD": "↑",
  "\uF0DE": "⇒",
  "\uF0DF": "↓",
  "\uF0E0": "→",
  "\uF0E1": "↑",
  "\uF0E2": "↓",
  "\uF0E8": "→",
  "\uF0E9": "↑",
  "\uF0EA": "↓",
  // Bullets & checkmarks (Symbol & Wingdings)
  "\uF0A7": "•",
  "\uF0B7": "•",
  "\uF0D8": "•",
  "\uF075": "•",
  "\uF076": "•",
  "\uF071": "•",
  "\uF07A": "•",
  "\uF0FC": "✓",
  // Greek letters (Symbol font)
  "\uF044": "Δ",
  "\uF053": "Σ",
  "\uF061": "α",
  "\uF062": "β",
  "\uF064": "δ",
  "\uF067": "γ",
  "\uF06C": "λ",
  "\uF06D": "μ",
  "\uF070": "π",
  "\uF073": "σ",
  "\uF074": "τ",
  // Math operators & punctuation (Symbol font)
  "\uF02B": "+",
  "\uF02D": "-",
  "\uF03D": "=",
  "\uF0A2": "′",
  "\uF0A3": "≤",
  "\uF0A5": "∞",
  "\uF0B0": "°",
  "\uF0B1": "±",
  "\uF0B3": "≥",
  "\uF0B4": "×",
  "\uF0B8": "÷",
  "\uF0B9": "≠",
  "\uF0BB": "≈",
  "\uF0D6": "√",
  "\uF0D7": "×",
  "\uF0F2": "∫",
};

export const PUA_CODEPOINT_RE = /[\uE000-\uF8FF\uFFFD]|[\u{F0000}-\u{10FFFF}]/gu;

/**
 * Replaces Symbol/Wingdings Private Use Area codepoints with their standard
 * Unicode equivalents and strips unmapped PUA/replacement glyphs.
 */
export function normalizePuaSymbols(text: string): string {
  return text.replace(PUA_CODEPOINT_RE, (ch) => PUA_SYMBOL_MAP[ch] ?? "");
}

/**
 * Sanitizes extracted slide text for display while preserving line breaks and
 * paragraph structure.
 */
export function sanitizeDisplaySnippet(text: string): string {
  return normalizePuaSymbols(text)
    .replace(/\u25A1/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .trim();
}
