/** Separators for prompts the chat UI drafts. Text after them is quoted
 * material, so it informs retrieval but never the learner's intent. */
export const EARLIER_REPLY = "\n\nAbout this earlier reply: ";
export const PASSAGE_FROM = "\n\nPassage from ";
export const WORKSHEET_PREFIX = "Educational PK practice. ";

export function learnerRequest(text: string) {
  const cuts = [text.indexOf(EARLIER_REPLY), text.indexOf(PASSAGE_FROM)].filter(index => index >= 0);
  return cuts.length ? text.slice(0, Math.min(...cuts)) : text;
}

/** A short conversation title from the learner's first message. */
export function threadTitle(text: string) {
  const passage = text.indexOf(PASSAGE_FROM);
  const source = text.startsWith(WORKSHEET_PREFIX) ? text.slice(WORKSHEET_PREFIX.length)
    : passage >= 0 ? text.slice(passage + PASSAGE_FROM.length).split(":\n")[0]
    : learnerRequest(text);
  const flat = source.replace(/\s+/g, " ").trim();
  if (flat.length <= 75) return flat;
  const cut = flat.slice(0, 74);
  const space = cut.lastIndexOf(" ");
  return space > 40 ? cut.slice(0, space).replace(/[\s,;:.-]+$/, "") + "…" : flat.slice(0, 75);
}

export function isSelfContained(text: string) {
  return text.startsWith(WORKSHEET_PREFIX) || learnerRequest(text) !== text;
}
