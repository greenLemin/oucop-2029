import { canonicalQuote, quoteMatchesSource } from "../finals/source-quote";
import { normalizeCitationMarkers } from "./citations";

/** Long enough to keep a full course or attachment excerpt. */
export const STORED_EXCERPT_LIMIT = 1600;

const unit = "(?:%|(?:mcg|μg|mg|g|mL|L|mmol|mEq|h|hr|hrs|hours?|min|minutes?)(?:\\/(?:kg|mL|L|h|hr|min))*)";
const number = "\\d+(?:\\.\\d+)?";
const quantity = new RegExp(`(?<![\\w.])(${number})(?:\\s*(?:-|–|to)\\s*(${number}))?\\s*(${unit})(?![\\w/])`, "gi");
const attribution = /\b(?:slide|lecture|source|table|notes?|handout|document|passage|excerpt)\b.{0,50}\b(?:states?|stated|lists?|listed|gives?|reports?|reported|says?|said|shows?|defines?|describes?)\b/i;

function quantities(text: string) {
  const plain = canonicalQuote(text).replace(/(\d),(?=\d{3}\b)/g, "$1");
  const found = new Set<string>();
  for (const [, low, high, rawUnit] of plain.matchAll(quantity)) {
    const u = rawUnit.toLowerCase().replace("μg", "mcg").replace(/^(?:hrs?|hours?)$/, "h").replace(/^minutes?$/, "min");
    for (const value of [low, high]) if (value) found.add(Number(value) + u);
  }
  return found;
}

/** A conservative spot-check of explicitly attributed text, not entailment.
 * Skip derived quantities, unquoted paraphrases and uninspectable media. */
export function citationConcerns(text: string, sources: readonly { id: string; excerpt?: string }[]) {
  const notes = new Set<string>();
  const excerpts = new Map(sources.map(s => [s.id, s.excerpt]));
  const normalized = normalizeCitationMarkers(text);
  let start = 0;
  for (const marker of normalized.matchAll(/(?:\[S\d+\][ \t]*)+/g)) {
    const claim = normalized.slice(Math.max(start, marker.index - 700), marker.index).split("\n").at(-1)!;
    start = marker.index + marker[0].length;
    const ids = marker[0].match(/S\d+/g)!;
    const passages = ids.map(id => excerpts.get(id));
    // A stored excerpt at either storage cap may omit text the model saw.
    if (passages.some(p => !p || p.length === 1250 || p.length >= STORED_EXCERPT_LIMIT ||
      p === "Native attachment supplied in this request.")) continue;
    const label = ids.join(", ");
    const quoted = /["“]([^"“”\n]{15,320})["”][.,;:]?\s*$/.exec(claim);
    const quote = quoted && (attribution.test(claim) || /:\s*$/.test(claim.slice(0, quoted.index)) ||
      quoted[1].trim().split(/\s+/).length >= 8) ? quoted[1].replace(/[.,;:]+$/, "") : undefined;
    if (quote && !passages.some(p => quoteMatchesSource(p!, quote, { caseInsensitive: true }))) {
      notes.add(`${label}: I couldn’t match the quotation to the cited excerpt. Check the original wording.`);
    } else if (attribution.test(claim) && !/[=×÷]|calculat|deriv|convert/i.test(claim)) {
      const available = quantities(passages.join("\n"));
      if ([...quantities(claim)].some(value => !available.has(value)))
        notes.add(`${label}: A reported value or unit differs from the excerpt. Check the source before using it.`);
    }
    if (notes.size >= 3) break;
  }
  return [...notes];
}
