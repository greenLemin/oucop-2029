import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StudyItem } from "../lib/finals/study-items";

const root = process.cwd();
const benchmarkOnly = process.argv.includes("--benchmark-only");
const read = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

const pkg = JSON.parse(read("package.json")) as {
  scripts: Record<string, string>;
};
const verifyRunner = read("scripts/run-verify.mjs");
const studyDeskSource = read("components/finals/StudyDesk.tsx");

// 1. Wiring invariants: package.json and scripts/run-verify.mjs must register this verifier.
assert.equal(
  pkg.scripts["verify:studydesk-memoization"],
  "tsx scripts/verify-studydesk-memoization.ts",
  "package.json must define verify:studydesk-memoization",
);
assert.match(
  verifyRunner,
  /verify:studydesk-memoization[\s\S]*scripts\/verify-studydesk-memoization\.ts/,
  "scripts/run-verify.mjs must register verify:studydesk-memoization",
);

// 2. Static invariants in components/finals/StudyDesk.tsx.
assert.match(
  studyDeskSource,
  /const\s+itemCitationsCache\s*=\s*new\s+WeakMap/,
  "StudyDesk.tsx must cache itemCitations in a module-level WeakMap",
);
assert.match(
  studyDeskSource,
  /export\s+const\s+UpcomingCardRow\s*=\s*memo\(function\s+UpcomingCardRow/,
  "UpcomingCardRow must be wrapped in React.memo",
);
assert.match(
  studyDeskSource,
  /export\s+const\s+SuspendedCardRow\s*=\s*memo\(function\s+SuspendedCardRow/,
  "SuspendedCardRow must be wrapped in React.memo",
);
assert.match(
  studyDeskSource,
  /export\s+const\s+SavedGuideRow\s*=\s*memo\(function\s+SavedGuideRow/,
  "SavedGuideRow must be wrapped in React.memo",
);
assert.match(
  studyDeskSource,
  /<details\s+className=\{styles\.subDisclosure\}\s+open=\{activeOpenSections\.upcoming\}>/,
  "Upcoming cards <details> must be controlled by activeOpenSections.upcoming",
);
assert.match(
  studyDeskSource,
  /<details\s+className=\{styles\.subDisclosure\}\s+open=\{activeOpenSections\.suspended\}>/,
  "Suspended cards <details> must be controlled by activeOpenSections.suspended",
);
assert.match(
  studyDeskSource,
  /\{activeOpenSections\.cards\s*&&\s*activeCard\s*&&\s*\(/,
  "Active card stage must be gated on activeOpenSections.cards",
);
assert.match(
  studyDeskSource,
  /\{activeOpenSections\.cards\s*&&\s*activeOpenSections\.upcoming\s*&&\s*future\.length\s*>\s*0\s*&&\s*\(/,
  "Upcoming card rows must be gated on activeOpenSections.cards && activeOpenSections.upcoming",
);
assert.match(
  studyDeskSource,
  /\{activeOpenSections\.cards\s*&&\s*activeOpenSections\.suspended\s*&&\s*suspended\.length\s*>\s*0\s*&&\s*\(/,
  "Suspended card rows must be gated on activeOpenSections.cards && activeOpenSections.suspended",
);
assert.match(
  studyDeskSource,
  /\{activeOpenSections\.saved\s*&&\s*\(\s*<div\s+className=\{styles\.disclosureBody\}>/,
  "Saved guides disclosure body must be gated on activeOpenSections.saved",
);
assert.match(
  studyDeskSource,
  /const\s+useIsomorphicLayoutEffect\s*=\s*typeof\s+window\s*===\s*'undefined'\s*\?\s*useEffect\s*:\s*useLayoutEffect;/,
  "StudyDesk.tsx must synchronize row action refs with useIsomorphicLayoutEffect",
);
assert.match(
  studyDeskSource,
  /const\s+printGuide\s*=\s*async\s*\([^)]*\)\s*=>\s*\{[\s\S]*?await\s+preloadChatMarkdown\(\)/,
  "StudyDesk.tsx printGuide must preserve await preloadChatMarkdown()",
);

// 3. Runtime checks: React.memo exports, itemCitations WeakMap stability, and SSR gating.
const styleStubHook = module.registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source:
          "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

type MemoExport = {
  $$typeof: symbol;
  type: { name?: string };
  compare: unknown;
};

const importFromRoot = (relPath: string) =>
  import(pathToFileURL(path.join(root, relPath)).href);

type StudyDeskMod = typeof import("../components/finals/StudyDesk");
type LazyMdMod = typeof import("../components/chat/LazyChatMarkdown");

let studyDeskMod: StudyDeskMod;
let lazyMdMod: LazyMdMod;
try {
  [studyDeskMod, lazyMdMod] = await Promise.all([
    importFromRoot("components/finals/StudyDesk.tsx") as Promise<StudyDeskMod>,
    importFromRoot("components/chat/LazyChatMarkdown.tsx") as Promise<LazyMdMod>,
  ]);
} finally {
  styleStubHook.deregister();
}

const {
  default: StudyDesk,
  itemCitations,
  UpcomingCardRow,
  SuspendedCardRow,
  SavedGuideRow,
} = studyDeskMod;

const REACT_MEMO = Symbol.for("react.memo");
for (const [name, component] of [
  ["UpcomingCardRow", UpcomingCardRow as unknown as MemoExport],
  ["SuspendedCardRow", SuspendedCardRow as unknown as MemoExport],
  ["SavedGuideRow", SavedGuideRow as unknown as MemoExport],
] as const) {
  assert.equal(
    component.$$typeof,
    REACT_MEMO,
    `${name} must be exported as a React.memo wrapper`,
  );
  assert.equal(
    component.compare,
    null,
    `${name} must use React.memo's default shallow prop comparison`,
  );
  assert.equal(
    component.type.name,
    name,
    `${name} must wrap its named component implementation`,
  );
}

// 4. Runtime check: itemCitations referential stability.
const now = 1_760_000_000_000;
const citedSources = [
  { id: "S1", label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" },
  { label: "Unidentified source", href: "/api/finals/pharmacokinetics/file/doc-2#page=3" },
];
const citedItem: StudyItem = {
  id: "guide-cited-1",
  kind: "guide",
  title: "Vancomycin Guide",
  body: "**Loading dose** 25–30 mg/kg [S1].",
  sources: citedSources,
  updatedAt: now,
};
const firstCitations = itemCitations(citedItem);
const secondCitations = itemCitations(citedItem);
assert.ok(Array.isArray(firstCitations) && firstCitations.length === 1, "itemCitations must extract sources with id");
assert.equal(
  Object.is(firstCitations, secondCitations),
  true,
  "itemCitations must return the identical array reference for unchanged item.sources",
);

const updatedItem: StudyItem = {
  ...citedItem,
  sources: [
    ...citedSources,
    { id: "S2", label: "PK Lecture 5 · p. 4", href: "/api/finals/pharmacokinetics/file/doc-3#page=4" },
  ],
};
const updatedCitations = itemCitations(updatedItem);
assert.ok(Array.isArray(updatedCitations) && updatedCitations.length === 2, "itemCitations must recompute when item.sources changes");
assert.equal(
  Object.is(firstCitations, updatedCitations),
  false,
  "itemCitations must return a new array reference when item.sources is replaced",
);

assert.equal(
  itemCitations({ ...citedItem, sources: undefined }),
  undefined,
  "itemCitations must return undefined when sources is undefined",
);
assert.equal(
  itemCitations({ ...citedItem, sources: [] }),
  undefined,
  "itemCitations must return undefined when sources is empty",
);
assert.equal(
  itemCitations({
    ...citedItem,
    sources: [{ label: "Legacy source", href: "/api/finals/pharmacokinetics/file/doc-2#page=5" }],
  }),
  undefined,
  "itemCitations must return undefined when no source has an id",
);

// 5. Runtime SSR check: closed disclosures omit ChatMarkdown, open disclosures render Markdown + inline citations.
function buildHiddenHeavyFixture(): StudyItem[] {
  const items: StudyItem[] = [];
  for (let i = 0; i < 10; i += 1) {
    items.push({
      id: `upcoming-${i}`,
      kind: "card",
      title: `Upcoming **card ${i}** [S1]`,
      body: `Upcoming answer ${i} with $CL = k_e V_d$.`,
      dueAt: Date.now() + 86_400_000 * (i + 1),
      sources: [
        { id: "S1", label: `PK Lecture ${i + 1} · p. 2`, href: `/api/finals/pharmacokinetics/file/doc-${i}#page=2` },
      ],
      updatedAt: now + i,
    });
  }
  for (let i = 0; i < 10; i += 1) {
    items.push({
      id: `suspended-${i}`,
      kind: "card",
      title: `Suspended **card ${i}** [S1]`,
      body: `Suspended answer ${i}.`,
      suspended: true,
      sources: [
        { id: "S1", label: `PK Lecture ${i + 1} · p. 4`, href: `/api/finals/pharmacokinetics/file/doc-${i}#page=4` },
      ],
      updatedAt: now + 100 + i,
    });
  }
  for (let i = 0; i < 10; i += 1) {
    items.push({
      id: `guide-${i}`,
      kind: "guide",
      title: `Saved Guide ${i}`,
      body: `## Guide ${i} Summary\n\nTarget **AUC/MIC** >= 400 [S1].`,
      sources: [
        { id: "S1", label: `PK Lecture ${i + 1} · p. 8`, href: `/api/finals/pharmacokinetics/file/doc-${i}#page=8` },
      ],
      updatedAt: now + 200 + i,
    });
  }
  return items;
}

const hiddenHeavyItems = buildHiddenHeavyFixture();
const makeStudy = (items: StudyItem[]) => ({
  items,
  itemsById: new Map(items.map((item) => [item.id, item])),
  ready: true,
  retryableError: false,
  status: "",
  syncRevision: 0,
  save: () => true,
  saveMany: () => true,
  patch: () => true,
  remove: () => true,
  retry: () => {},
});

// Before preloading ChatMarkdown, closed disclosures must emit 0 ChatMarkdown markup.
const closedNoDueHtml = renderToStaticMarkup(
  createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    study: makeStudy(hiddenHeavyItems),
  }),
);
assert.ok(closedNoDueHtml.includes("Review flashcards · 0 due"), "Closed StudyDesk must show 0 due cards count");
assert.ok(closedNoDueHtml.includes("Upcoming cards · 10"), "Closed StudyDesk must show upcoming count");
assert.ok(closedNoDueHtml.includes("Suspended cards · 10"), "Closed StudyDesk must show suspended count");
assert.ok(closedNoDueHtml.includes("Saved guides, quizzes &amp; notes · 10"), "Closed StudyDesk must show saved guides count");
assert.equal(closedNoDueHtml.includes("chat-markdown"), false, "Closed disclosures must not mount ChatMarkdown");
assert.equal(closedNoDueHtml.includes("chat-inline-cite"), false, "Closed disclosures must not render inline citations");
assert.equal(closedNoDueHtml.includes("Guide 0 Summary"), false, "Closed saved disclosure must not render saved guide bodies");
assert.equal(closedNoDueHtml.includes("Upcoming **card 0**"), false, "Closed upcoming disclosure must not render upcoming cards");
assert.equal(closedNoDueHtml.includes("Suspended **card 0**"), false, "Closed suspended disclosure must not render suspended cards");

// Even with a due card, initialSection="plan" keeps cards closed and omits active card ChatMarkdown.
const dueCard: StudyItem = {
  id: "due-card-1",
  kind: "card",
  title: "Active **due prompt** [S1]",
  body: "Active answer body",
  sources: [{ id: "S1", label: "PK Lecture 1 · p. 1", href: "/api/finals/pharmacokinetics/file/doc-0#page=1" }],
  updatedAt: now + 500,
};
const closedPlanHtml = renderToStaticMarkup(
  createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    initialSection: "plan",
    study: makeStudy([dueCard, ...hiddenHeavyItems]),
  }),
);
assert.ok(closedPlanHtml.includes("Review flashcards · 1 due"), "Plan-first StudyDesk must show due card count in summary");
assert.equal(closedPlanHtml.includes("due prompt"), false, "Closed cards disclosure must not mount active card ChatMarkdown");
assert.equal(closedPlanHtml.includes("chat-markdown"), false, "Plan-first StudyDesk with closed disclosures must not mount ChatMarkdown");

// After preloading ChatMarkdown, expanded disclosures render full Markdown and interactive inline citations.
await lazyMdMod.preloadChatMarkdown();
const expandedHtml = renderToStaticMarkup(
  createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    initialOpenSections: { cards: true, upcoming: true, suspended: true, saved: true },
    study: makeStudy([dueCard, ...hiddenHeavyItems]),
  }),
);
assert.ok(expandedHtml.includes("<strong>due prompt</strong>"), "Expanded cards disclosure must render active card Markdown");
assert.ok(expandedHtml.includes("<strong>card 0</strong>"), "Expanded upcoming/suspended disclosures must render card Markdown");
assert.ok(expandedHtml.includes("<h2>Guide 0 Summary</h2>"), "Expanded saved disclosure must render guide Markdown headings");
assert.ok(expandedHtml.includes('class="chat-inline-cite"'), "Expanded disclosures must render interactive .chat-inline-cite buttons");

// 6. Deterministic React 19 createRoot + spy verification:
//    - 0 ChatMarkdown mounts & 0 loadChatMarkdownModule calls when disclosures are closed
//    - 0 re-renders of unchanged open items during keystrokes, clock ticks, and sibling edits.
let spyMarkdownRenders = 0;
let spyLoadCalls = 0;
const spyRenderCountsByText = new Map<string, number>();

const spyHook = module.registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url.endsWith("/components/chat/LazyChatMarkdown.tsx")) {
      return { ...resolved, url: `${resolved.url}?spy=1` };
    }
    return resolved;
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source:
          "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    if (url.endsWith("/components/chat/LazyChatMarkdown.tsx?spy=1")) {
      return {
        format: "module",
        source: `
          import { createElement, memo } from "react";
          export const ChatMarkdown = memo(function ChatMarkdown(props) {
            globalThis.__STUDYDESK_SPY__.onRender(props.text);
            return createElement("span", { "data-spy-md": "true" }, props.text);
          });
          export async function preloadChatMarkdown() {
            globalThis.__STUDYDESK_SPY__.onLoad();
          }
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

(globalThis as Record<string, unknown>).__STUDYDESK_SPY__ = {
  onRender(text: string) {
    spyMarkdownRenders += 1;
    spyRenderCountsByText.set(text, (spyRenderCountsByText.get(text) ?? 0) + 1);
  },
  onLoad() {
    spyLoadCalls += 1;
  },
};

let SpiedStudyDesk: StudyDeskMod["default"];
try {
  const spiedMod = (await import(
    `${pathToFileURL(path.join(root, "components/finals/StudyDesk.tsx")).href}?spy=1`
  )) as StudyDeskMod;
  SpiedStudyDesk = spiedMod.default;
} finally {
  spyHook.deregister();
}

// Minimal DOM harness for React 19 createRoot
class FakeNode {
  nodeType: number;
  nodeName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  nodeValue: string | null = null;

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
}

class FakeText extends FakeNode {
  constructor(text: string, ownerDocument: FakeDocument) {
    super(3, "#text", ownerDocument);
    this.nodeValue = text;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<(event: unknown) => void>>();
  style: Record<string, string> = {};
  value = "";
  checked = false;
  open = false;
  disabled = false;
  selected = false;
  defaultSelected = false;
  type = "";

  get options(): FakeElement[] {
    return this.childNodes.filter(
      (n): n is FakeElement => n instanceof FakeElement && n.tagName === "OPTION",
    );
  }

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    return this.childNodes
      .map((child) => (child instanceof FakeText ? (child.nodeValue ?? "") : (child as FakeElement).textContent))
      .join("");
  }

  set textContent(val: string) {
    this.childNodes = val ? [new FakeText(val, this.ownerDocument)] : [];
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === "open") this.open = true;
    if (name === "disabled") this.disabled = true;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "open") this.open = false;
    if (name === "disabled") this.disabled = false;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type ?? "");
    const pathNodes: FakeNode[] = [this];
    let cursor: FakeNode | null = this.parentNode;
    while (cursor) {
      pathNodes.push(cursor);
      cursor = cursor.parentNode;
    }
    event.target = this;
    for (const node of pathNodes) {
      if (node instanceof FakeElement) {
        event.currentTarget = node;
        for (const fn of node.listeners.get(type) ?? []) {
          fn(event);
        }
      }
    }
    for (const fn of this.ownerDocument.listeners.get(type) ?? []) {
      fn(event);
    }
    return !event.defaultPrevented;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  closest(): FakeElement | null {
    return null;
  }

  querySelectorAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const results: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      if (node instanceof FakeElement) {
        if (predicate(node)) results.push(node);
        for (const child of node.childNodes) walk(child);
      }
    };
    walk(this);
    return results;
  }
}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  listeners = new Map<string, Set<(event: unknown) => void>>();
  defaultView: unknown = null;

  constructor() {
    super(9, "#document", null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  querySelector(): null {
    return null;
  }
}

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Node: globalThis.Node,
  Element: globalThis.Element,
  IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
};

const fakeDoc = new FakeDocument();
const scheduledIntervals: Array<() => void> = [];
const fakeWindow = {
  document: fakeDoc,
  navigator: { userAgent: "node" },
  location: { href: "http://localhost/" },
  addEventListener() {},
  removeEventListener() {},
  setTimeout(fn: () => void) {
    fn();
    return 1;
  },
  clearTimeout() {},
  setInterval(fn: () => void) {
    scheduledIntervals.push(fn);
    return scheduledIntervals.length;
  },
  clearInterval() {},
  requestAnimationFrame(fn: () => void) {
    fn();
    return 1;
  },
  cancelAnimationFrame() {},
  localStorage: {
    getItem: () => null,
    setItem() {},
    removeItem() {},
  },
  HTMLElement: FakeElement,
  HTMLIFrameElement: class FakeIFrameElement extends FakeElement {},
  Element: FakeElement,
  Node: FakeNode,
};
fakeDoc.defaultView = fakeWindow;

Object.assign(globalThis, {
  window: fakeWindow,
  document: fakeDoc,
  HTMLElement: FakeElement,
  HTMLIFrameElement: fakeWindow.HTMLIFrameElement,
  Element: FakeElement,
  Node: FakeNode,
  IS_REACT_ACT_ENVIRONMENT: true,
});

try {
  const { createRoot } = await import("react-dom/client");
  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const rootHandle = createRoot(container as unknown as Element);

  const studyObj = makeStudy(hiddenHeavyItems);

  // Mount StudyDesk with 0 due cards, 10 upcoming, 10 suspended, 10 saved guides (all closed).
  await act(async () => {
    rootHandle.render(
      createElement(SpiedStudyDesk, {
        course: "pharmacokinetics",
        coverage: [],
        misses: [],
        study: studyObj,
      }),
    );
  });

  assert.equal(
    spyMarkdownRenders,
    0,
    `Expected 0 ChatMarkdown mounts on initial render with closed disclosures, got ${spyMarkdownRenders}`,
  );
  assert.equal(
    spyLoadCalls,
    0,
    `Expected 0 preloadChatMarkdown calls on initial render, got ${spyLoadCalls}`,
  );

  // Fire the 60-second clock tick while disclosures remain closed.
  await act(async () => {
    for (const tick of scheduledIntervals) tick();
  });
  assert.equal(
    spyMarkdownRenders,
    0,
    "Clock tick must not mount ChatMarkdown while disclosures are closed",
  );

  const getReactProps = (el: FakeElement): Record<string, unknown> => {
    const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    return key ? ((el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
  };

  const clickElement = (el: FakeElement) => {
    const onClick = getReactProps(el).onClick as ((event: Record<string, unknown>) => void) | undefined;
    if (typeof onClick !== "function") {
      assert.fail(`Expected React onClick handler on <${el.tagName}>`);
    }
    onClick({
      type: "click",
      target: el,
      currentTarget: el,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    });
  };

  // Open Saved guides, quizzes & notes disclosure.
  const savedSummary = container.querySelectorAll(
    (el) => el.tagName === "SUMMARY" && el.textContent.includes("Saved guides, quizzes & notes"),
  )[0];
  assert.ok(savedSummary, "Saved guides summary must be present");
  await act(async () => {
    clickElement(savedSummary);
  });
  assert.equal(
    spyMarkdownRenders,
    10,
    `Expected 10 ChatMarkdown mounts after opening Saved guides, got ${spyMarkdownRenders}`,
  );

  // Open Review flashcards disclosure and click + New card, then simulate 10 keystrokes in Front/Back.
  const cardsSummary = container.querySelectorAll(
    (el) => el.tagName === "SUMMARY" && el.textContent.includes("Review flashcards"),
  )[0];
  assert.ok(cardsSummary, "Review flashcards summary must be present");
  await act(async () => {
    clickElement(cardsSummary);
  });

  const newCardBtn = container.querySelectorAll(
    (el) => el.tagName === "BUTTON" && el.textContent.includes("+ New card"),
  )[0];
  assert.ok(newCardBtn, "+ New card button must be present");
  await act(async () => {
    clickElement(newCardBtn);
  });

  const frontInput = container.querySelectorAll(
    (el) => el.tagName === "INPUT" && el.getAttribute("placeholder") === "Prompt or question",
  )[0];
  assert.ok(frontInput, "New card front input must be present");

  const rendersBeforeKeystrokes = spyMarkdownRenders;
  const keystrokeStart = performance.now();
  for (let i = 1; i <= 10; i += 1) {
    await act(async () => {
      const nextValue = `Typed prompt ${i}`;
      frontInput.value = nextValue;
      const onChange = getReactProps(frontInput).onChange as
        | ((event: { target: { value: string } }) => void)
        | undefined;
      if (typeof onChange !== "function") {
        assert.fail("Expected React onChange handler on frontInput");
      }
      onChange({ target: { value: nextValue } });
    });
  }
  const keystrokeElapsedMs = performance.now() - keystrokeStart;

  assert.equal(
    spyMarkdownRenders,
    rendersBeforeKeystrokes,
    `Typing 10 keystrokes must trigger 0 ChatMarkdown re-renders on unchanged open items (delta=${spyMarkdownRenders - rendersBeforeKeystrokes})`,
  );

  // Also trigger a 60-second clock tick while Saved guides are open.
  await act(async () => {
    for (const tick of scheduledIntervals) tick();
  });
  assert.equal(
    spyMarkdownRenders,
    rendersBeforeKeystrokes,
    "60-second clock tick must trigger 0 ChatMarkdown re-renders on unchanged open items",
  );

  // Open Upcoming cards and Suspended cards, then click Edit on the first upcoming card.
  const upcomingSummary = container.querySelectorAll(
    (el) => el.tagName === "SUMMARY" && el.textContent.includes("Upcoming cards"),
  )[0];
  const suspendedSummary = container.querySelectorAll(
    (el) => el.tagName === "SUMMARY" && el.textContent.includes("Suspended cards"),
  )[0];
  assert.ok(upcomingSummary && suspendedSummary, "Upcoming and Suspended summaries must be present");

  await act(async () => {
    clickElement(upcomingSummary);
    clickElement(suspendedSummary);
  });
  assert.equal(
    spyMarkdownRenders,
    30,
    `Expected 30 total ChatMarkdown mounts after opening Saved (10) + Upcoming (10) + Suspended (10), got ${spyMarkdownRenders}`,
  );

  // Click Edit on the first upcoming card; only that row's isEditing changes, so the other 29 items must not re-render.
  const editButtons = container.querySelectorAll(
    (el) => el.tagName === "BUTTON" && el.textContent === "Edit",
  );
  assert.ok(editButtons.length >= 20, "Expected Edit buttons for upcoming and suspended cards");
  const rendersBeforeEditClick = spyMarkdownRenders;
  await act(async () => {
    clickElement(editButtons[0]);
  });
  // Even for the edited card, ChatMarkdown itself receives identical text & memoized citations, so 0 ChatMarkdown re-renders!
  assert.equal(
    spyMarkdownRenders,
    rendersBeforeEditClick,
    `Opening inline editor on one card must trigger 0 ChatMarkdown re-renders (delta=${spyMarkdownRenders - rendersBeforeEditClick})`,
  );

  // Clean up
  await act(async () => {
    rootHandle.unmount();
  });

  if (benchmarkOnly) {
    console.log(
      `[benchmark-only] 10 simulated keystrokes with 10 open saved guides completed in ${keystrokeElapsedMs.toFixed(2)} ms (0 ChatMarkdown re-renders).`,
    );
  }
} finally {
  delete (globalThis as Record<string, unknown>).__STUDYDESK_SPY__;
  Object.assign(globalThis, savedGlobals);
}

console.log(
  "StudyDesk memoization & disclosure gating verification passed (WeakMap citations, React.memo rows, 0 hidden ChatMarkdown mounts, 0 re-renders on keystrokes/clock/sibling edits).",
);
