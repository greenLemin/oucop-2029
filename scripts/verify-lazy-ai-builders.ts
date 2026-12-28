import assert from "node:assert/strict";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import type { CoursePracticeCapabilities } from "../lib/finals/practice-tool";
import type { DocumentSummary, Objective, PracticeFormat } from "../lib/finals/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Minimal DOM + Storage + IndexedDB shim for mounting React client trees in Node
// ---------------------------------------------------------------------------
type Listener = (event: unknown) => void;

class MiniEventTarget {
  private listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: { type: string; target?: unknown; currentTarget?: unknown; bubbles?: boolean; cancelable?: boolean; defaultPrevented?: boolean; preventDefault?: () => void; stopPropagation?: () => void }) {
    if (!event.preventDefault) {
      event.preventDefault = () => {
        event.defaultPrevented = true;
      };
    }
    if (!event.stopPropagation) {
      event.stopPropagation = () => {};
    }
    if (!event.target) event.target = this;
    const set = this.listeners.get(event.type);
    if (set) {
      for (const fn of Array.from(set)) {
        event.currentTarget = this;
        fn(event);
      }
    }
    return !event.defaultPrevented;
  }
}

class MiniNode extends MiniEventTarget {
  nodeType: number;
  nodeName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument | null = null;
  private _nodeValue = "";

  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDocument | null) {
    super();
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  get nodeValue(): string {
    return this._nodeValue;
  }

  set nodeValue(val: string) {
    this._nodeValue = String(val ?? "");
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._nodeValue;
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._nodeValue = String(val ?? "");
      return;
    }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (val !== "" && val !== null && val !== undefined) {
      this.appendChild(new MiniText(String(val), this.ownerDocument));
    }
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MiniText extends MiniNode {
  constructor(text: string, ownerDocument: MiniDocument | null) {
    super(3, "#text", ownerDocument);
    this.nodeValue = text;
  }
}

class MiniComment extends MiniNode {
  constructor(text: string, ownerDocument: MiniDocument | null) {
    super(8, "#comment", ownerDocument);
    this.nodeValue = text;
  }
}

class MiniElement extends MiniNode {
  tagName: string;
  namespaceURI: string;
  attributesMap = new Map<string, string>();
  style: Record<string, string> = {};
  value = "";
  defaultValue = "";
  checked = false;
  defaultChecked = false;
  selected = false;
  disabled = false;
  hidden = false;
  type = "";
  name = "";
  open = false;

  constructor(tagName: string, ownerDocument: MiniDocument | null, ns = "http://www.w3.org/1999/xhtml") {
    const normalized = ns === "http://www.w3.org/1999/xhtml" ? tagName.toUpperCase() : tagName;
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.namespaceURI = ns;
  }

  get className(): string {
    return this.attributesMap.get("class") ?? "";
  }

  set className(val: string) {
    this.attributesMap.set("class", String(val ?? ""));
  }

  get id(): string {
    return this.attributesMap.get("id") ?? "";
  }

  set id(val: string) {
    this.attributesMap.set("id", String(val ?? ""));
  }

  get innerHTML(): string {
    return this.textContent;
  }

  set innerHTML(val: string) {
    this.textContent = val;
  }

  get options(): MiniElement[] {
    return this.findAll((el) => el.tagName === "OPTION");
  }

  setAttribute(name: string, value: string) {
    const key = name.toLowerCase();
    this.attributesMap.set(key, String(value));
    if (key === "hidden") this.hidden = true;
    if (key === "value") this.value = String(value);
    if (key === "type") this.type = String(value);
    if (key === "name") this.name = String(value);
    if (key === "disabled") this.disabled = true;
  }

  setAttributeNS(_ns: string | null, name: string, value: string) {
    this.setAttribute(name, value);
  }

  removeAttribute(name: string) {
    const key = name.toLowerCase();
    this.attributesMap.delete(key);
    if (key === "hidden") this.hidden = false;
    if (key === "disabled") this.disabled = false;
  }

  getAttribute(name: string): string | null {
    return this.attributesMap.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    const key = name.toLowerCase();
    if (key === "hidden") return this.hidden || this.attributesMap.has("hidden");
    return this.attributesMap.has(key);
  }

  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  blur() {}

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
  }

  dispatchBubble(event: { type: string; target?: unknown; currentTarget?: unknown; bubbles?: boolean; cancelable?: boolean; defaultPrevented?: boolean; preventDefault?: () => void; stopPropagation?: () => void }) {
    if (!event.target) event.target = this;
    this.dispatchEvent(event);
    if (!event.bubbles) return !event.defaultPrevented;
    let cur: MiniNode | null = this.parentNode;
    while (cur) {
      cur.dispatchEvent(event);
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }

  click() {
    this.dispatchBubble({ type: "click", bubbles: true, cancelable: true });
  }

  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const results: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      if (node instanceof MiniElement && predicate(node)) results.push(node);
      for (const child of node.childNodes) visit(child);
    };
    visit(this);
    return results;
  }

  findOne(predicate: (el: MiniElement) => boolean): MiniElement | undefined {
    return this.findAll(predicate)[0];
  }
}

class MiniDocument extends MiniNode {
  documentElement: MiniElement;
  body: MiniElement;
  head: MiniElement;
  activeElement: MiniElement | null = null;
  defaultView: unknown = null;

  constructor() {
    super(9, "#document", null);
    this.ownerDocument = this;
    this.documentElement = new MiniElement("html", this);
    this.head = new MiniElement("head", this);
    this.body = new MiniElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tagName: string) {
    return new MiniElement(tagName, this);
  }

  createElementNS(ns: string, tagName: string) {
    return new MiniElement(tagName, this, ns);
  }

  createTextNode(text: string) {
    return new MiniText(text, this);
  }

  createComment(text: string) {
    return new MiniComment(text, this);
  }

  createEvent() {
    return {
      type: "",
      bubbles: false,
      cancelable: false,
      initEvent(type: string, bubbles: boolean, cancelable: boolean) {
        this.type = type;
        this.bubbles = bubbles;
        this.cancelable = cancelable;
      },
    };
  }
}

class MiniLocation {
  private url: URL;
  constructor(href: string) {
    this.url = new URL(href);
  }
  get href() { return this.url.href; }
  set href(next: string) { this.url = new URL(next, this.url.origin); }
  get origin() { return this.url.origin; }
  get pathname() { return this.url.pathname; }
  get search() { return this.url.search; }
  get hash() { return this.url.hash; }
  setHref(next: string) { this.url = new URL(next, this.url.origin); }
  assign(next: string) { this.url = new URL(next, this.url.origin); }
  reload() {}
}

class MiniStorage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, String(value)); }
  removeItem(key: string) { this.map.delete(key); }
  clear() { this.map.clear(); }
  key(index: number) { return Array.from(this.map.keys())[index] ?? null; }
}

// Fake IndexedDB that records every access to the "guestAI" store (used by listGuestAI)
function createTrackingIndexedDB() {
  const storeReads = new Map<string, number>();
  const databases = new Map<string, { stores: Map<string, Map<string, unknown>> }>();

  const makeRequest = <T,>(run: () => T) => {
    const req: {
      result?: T;
      error: Error | null;
      onsuccess: ((ev?: unknown) => void) | null;
      onerror: ((ev?: unknown) => void) | null;
    } = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.({});
      } catch (err) {
        req.error = err instanceof Error ? err : new Error(String(err));
        req.onerror?.({});
      }
    });
    return req;
  };

  const indexedDB = {
    open(name: string) {
      const req: {
        result?: unknown;
        transaction?: unknown;
        error: Error | null;
        onupgradeneeded: ((ev?: unknown) => void) | null;
        onsuccess: ((ev?: unknown) => void) | null;
        onerror: ((ev?: unknown) => void) | null;
      } = { result: undefined, transaction: undefined, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };

      queueMicrotask(() => {
        let entry = databases.get(name);
        const isNew = !entry;
        if (!entry) {
          entry = { stores: new Map() };
          databases.set(name, entry);
        }
        const makeObjectStore = (storeName: string) => {
          if (!entry!.stores.has(storeName)) entry!.stores.set(storeName, new Map());
          const store = entry!.stores.get(storeName)!;
          const recordRead = () => {
            storeReads.set(storeName, (storeReads.get(storeName) ?? 0) + 1);
          };
          const makeIndex = () => ({
            getAll: () => {
              recordRead();
              return makeRequest(() => Array.from(store.values()));
            },
          });
          return {
            indexNames: { contains: () => false },
            getAll: () => {
              recordRead();
              return makeRequest(() => Array.from(store.values()));
            },
            get: (key: string) => {
              recordRead();
              return makeRequest(() => store.get(key));
            },
            put: (value: Record<string, unknown>) =>
              makeRequest(() => {
                const k = String(value.id ?? value.key ?? Math.random());
                store.set(k, value);
                return k;
              }),
            delete: (key: string) =>
              makeRequest(() => {
                store.delete(key);
                return undefined;
              }),
            index: () => makeIndex(),
            createIndex: () => makeIndex(),
          };
        };
        const db = {
          objectStoreNames: {
            contains: (storeName: string) => entry!.stores.has(storeName),
          },
          createObjectStore(storeName: string) {
            return makeObjectStore(storeName);
          },
          transaction(storeNames: string | string[]) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx: {
              oncomplete: (() => void) | null;
              onerror: (() => void) | null;
              onabort: (() => void) | null;
              error: Error | null;
              objectStore: (storeName: string) => unknown;
            } = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              objectStore: makeObjectStore,
            };
            void names;
            queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
            return tx;
          },
          close() {},
        };
        req.result = db;
        req.transaction = { objectStore: makeObjectStore };
        if (isNew) req.onupgradeneeded?.({});
        req.onsuccess?.({});
      });
      return req;
    },
  };

  return {
    indexedDB,
    getStoreReads: (storeName: string) => storeReads.get(storeName) ?? 0,
    resetCounts: () => storeReads.clear(),
  };
}

// Install global browser shims BEFORE importing client components
const miniDoc = new MiniDocument();
const miniWindow = new MiniEventTarget() as MiniEventTarget & Record<string, unknown>;
const miniLocation = new MiniLocation("http://localhost:3000/courses/pharmacokinetics?view=practice");
const localStorageShim = new MiniStorage();
const sessionStorageShim = new MiniStorage();
const idbTracker = createTrackingIndexedDB();

const miniHistory: {
  state: unknown;
  pushState(state: unknown, title: string, url?: string | URL | null): void;
  replaceState(state: unknown, title: string, url?: string | URL | null): void;
} = {
  state: {},
  pushState(state: unknown, _title: string, url?: string | URL | null) {
    this.state = state;
    if (url) miniLocation.setHref(String(url));
  },
  replaceState(state: unknown, _title: string, url?: string | URL | null) {
    this.state = state;
    if (url) miniLocation.setHref(String(url));
  },
};

class MiniIFrameElement extends MiniElement {}

Object.assign(miniWindow, {
  document: miniDoc,
  location: miniLocation,
  history: miniHistory,
  localStorage: localStorageShim,
  sessionStorage: sessionStorageShim,
  indexedDB: idbTracker.indexedDB,
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
  setInterval: globalThis.setInterval.bind(globalThis),
  clearInterval: globalThis.clearInterval.bind(globalThis),
  requestAnimationFrame: (cb: (ts: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  HTMLElement: MiniElement,
  HTMLIFrameElement: MiniIFrameElement,
  SVGElement: MiniElement,
  Element: MiniElement,
  Node: MiniNode,
  Text: MiniText,
  Comment: MiniComment,
  navigator: { onLine: true, userAgent: "node-test" },
});
miniDoc.defaultView = miniWindow;

Object.defineProperties(globalThis, {
  window: { value: miniWindow, configurable: true, writable: true },
  document: { value: miniDoc, configurable: true, writable: true },
  location: { value: miniLocation, configurable: true, writable: true },
  history: { value: miniHistory, configurable: true, writable: true },
  localStorage: { value: localStorageShim, configurable: true, writable: true },
  sessionStorage: { value: sessionStorageShim, configurable: true, writable: true },
  indexedDB: { value: idbTracker.indexedDB, configurable: true, writable: true },
  HTMLElement: { value: MiniElement, configurable: true, writable: true },
  HTMLIFrameElement: { value: MiniIFrameElement, configurable: true, writable: true },
  SVGElement: { value: MiniElement, configurable: true, writable: true },
  Element: { value: MiniElement, configurable: true, writable: true },
  Node: { value: MiniNode, configurable: true, writable: true },
});

// Track all fetch requests
const fetchRequests: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  fetchRequests.push(url);
  if (url.includes("view=coverage")) {
    return new Response(JSON.stringify({ coverage: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.includes("/custom-exams")) {
    return new Response(
      JSON.stringify({
        exams: [],
        more: false,
        calculationObjectives: [],
        generationReady: true,
        corpusReady: true,
        generationMode: "grounded",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  if (url.includes("/guest-ai")) {
    return new Response(
      JSON.stringify({
        available: true,
        generationReady: true,
        corpusReady: true,
        generationMode: "grounded",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  return new Response(JSON.stringify({}), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}) as typeof fetch;

// Register CSS stub hook so importing components with CSS modules works in Node
const rootDir = process.cwd();
const styleStubHook = module.registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source: "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const importFromRoot = (relPath: string) => import(pathToFileURL(path.join(rootDir, relPath)).href);

let Practice: typeof import("../components/finals/Practice").Practice;
let GuestPractice: typeof import("../components/finals/GuestPractice").GuestPractice;

try {
  const [practiceMod, guestMod] = await Promise.all([
    importFromRoot("components/finals/Practice.tsx"),
    importFromRoot("components/finals/GuestPractice.tsx"),
  ]);
  Practice = practiceMod.Practice;
  GuestPractice = guestMod.GuestPractice;
} finally {
  styleStubHook.deregister();
}

const sampleObjectives: Objective[] = [
  { id: "L1-LO1", title: "Calculate half-life from clearance and volume of distribution", topic: "Clearance" },
  { id: "L1-LO2", title: "Interpret steady-state plasma concentrations", topic: "Dosing" },
];
const sampleDocuments: DocumentSummary[] = [
  { id: "doc-1", title: "Lecture 1", kind: "lecture", group: "Lectures", pages: 20 },
];
const sampleFormat: PracticeFormat = {
  versions: { V1: { total: 25, written: 0 } },
  suggestedMinutes: 60,
  pointsPerQuestion: 2,
  formulaPages: {},
};

const premadeCapabilities: CoursePracticeCapabilities = {
  hasPremade: true,
  hasCatalogDrills: true,
  drillableObjectiveIds: sampleObjectives.map((objective) => objective.id),
  calculationTopics: [],
  hasDrills: true,
  initialTool: "premade",
};
const drillsCapabilities: CoursePracticeCapabilities = {
  ...premadeCapabilities,
  initialTool: "drills",
};
const aiCapabilities: CoursePracticeCapabilities = {
  ...premadeCapabilities,
  initialTool: "ai",
};
const customOnlyCapabilities: CoursePracticeCapabilities = {
  hasPremade: false,
  hasCatalogDrills: false,
  drillableObjectiveIds: [],
  calculationTopics: [],
  hasDrills: false,
  initialTool: "premade",
};

function makePracticeProps(overrides: Partial<Parameters<typeof Practice>[0]> = {}): Parameters<typeof Practice>[0] {
  return {
    course: "pharmacokinetics",
    documents: sampleDocuments,
    versions: ["V1"],
    objectives: sampleObjectives,
    versionActivity: [],
    open: null,
    expired: null,
    activityUnavailable: false,
    capabilities: premadeCapabilities,
    format: sampleFormat,
    ...overrides,
  };
}

function makeGuestPracticeProps(overrides: Partial<Parameters<typeof GuestPractice>[0]> = {}): Parameters<typeof GuestPractice>[0] {
  return {
    course: "pharmacokinetics",
    documents: sampleDocuments,
    examDetails: sampleFormat.versions,
    revisions: { V1: "rev-1" },
    drillableIds: ["L1-LO1"],
    objectives: sampleObjectives,
    formulaPages: {},
    pointsPerQuestion: 2,
    suggestedMinutes: 60,
    capabilities: premadeCapabilities,
    initialSection: "premade",
    ...overrides,
  };
}

async function flushEffects() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

function findButtonByText(container: MiniElement, text: string): MiniElement {
  const btn = container.findOne((el) => el.tagName === "BUTTON" && el.textContent.includes(text));
  assert.ok(btn, `Expected button containing "${text}"`);
  return btn;
}

function findAiWorkspace(container: MiniElement): MiniElement | undefined {
  return container.findOne((el) => el.className.split(/\s+/).includes("ai-workspace"));
}

function clearTrackers() {
  fetchRequests.length = 0;
  idbTracker.resetCounts();
}

try {
  // -------------------------------------------------------------------------
  // 1. SSR / Static markup checks for initial render omission vs inclusion
  // -------------------------------------------------------------------------
  {
    const premadeHtml = renderToStaticMarkup(React.createElement(Practice, makePracticeProps()));
    assert.equal(premadeHtml.includes("ai-workspace"), false, "Practice on premade omits .ai-workspace on initial render");

    const drillsHtml = renderToStaticMarkup(
      React.createElement(Practice, makePracticeProps({ capabilities: drillsCapabilities })),
    );
    assert.equal(drillsHtml.includes("ai-workspace"), false, "Practice on drills omits .ai-workspace on initial render");

    const aiHtml = renderToStaticMarkup(
      React.createElement(Practice, makePracticeProps({ capabilities: aiCapabilities })),
    );
    assert.equal(aiHtml.includes("ai-workspace"), true, "Practice with initialTool='ai' mounts .ai-workspace immediately");

    const customOnlyHtml = renderToStaticMarkup(
      React.createElement(Practice, makePracticeProps({ customOnly: true, capabilities: customOnlyCapabilities })),
    );
    assert.equal(customOnlyHtml.includes("ai-workspace"), true, "Practice in customOnly course mounts .ai-workspace immediately");

    const guestPremadeHtml = renderToStaticMarkup(React.createElement(GuestPractice, makeGuestPracticeProps()));
    assert.equal(guestPremadeHtml.includes("ai-workspace"), false, "GuestPractice on premade omits .ai-workspace on initial render");

    const guestDrillsHtml = renderToStaticMarkup(
      React.createElement(GuestPractice, makeGuestPracticeProps({ initialSection: "drills" })),
    );
    assert.equal(guestDrillsHtml.includes("ai-workspace"), false, "GuestPractice on drills omits .ai-workspace on initial render");

    const guestReviewHtml = renderToStaticMarkup(
      React.createElement(GuestPractice, makeGuestPracticeProps({ initialSection: "review" })),
    );
    assert.equal(guestReviewHtml.includes("ai-workspace"), false, "GuestPractice on review omits .ai-workspace on initial render");

    const guestAiHtml = renderToStaticMarkup(
      React.createElement(GuestPractice, makeGuestPracticeProps({ initialSection: "ai" })),
    );
    assert.equal(guestAiHtml.includes("ai-workspace"), true, "GuestPractice with initialSection='ai' mounts .ai-workspace immediately");
  }

  // -------------------------------------------------------------------------
  // 2. Interactive Practice lifecycle: zero fetches on premade -> click AI ->
  //    fetches once -> switch back preserves hidden mount -> course change resets
  // -------------------------------------------------------------------------
  {
    clearTrackers();
    miniLocation.setHref("http://localhost:3000/courses/pharmacokinetics?view=practice");
    const container = miniDoc.createElement("div");
    miniDoc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(React.createElement(Practice, makePracticeProps()));
    });
    await flushEffects();

    assert.equal(findAiWorkspace(container), undefined, "Practice premade initial mount does not render .ai-workspace");
    assert.equal(
      fetchRequests.filter((u) => u.includes("view=coverage")).length,
      0,
      "Practice premade initial mount triggers zero ?view=coverage requests",
    );
    assert.equal(
      fetchRequests.filter((u) => u.includes("/custom-exams")).length,
      0,
      "Practice premade initial mount triggers zero /custom-exams requests",
    );

    // Click AI exams tab -> mounts CustomExams and fetches coverage + custom-exams once
    const aiBtn = findButtonByText(container, "AI exams");
    await act(async () => {
      aiBtn.click();
    });
    await flushEffects();

    const aiWorkspace = findAiWorkspace(container);
    assert.ok(aiWorkspace, "Clicking AI exams mounts .ai-workspace");
    assert.equal(aiWorkspace.hidden, false, ".ai-workspace is visible when AI tab is active");
    assert.equal(
      fetchRequests.filter((u) => u.includes("view=coverage")).length,
      1,
      "Opening AI tab triggers exactly one ?view=coverage request",
    );
    assert.equal(
      fetchRequests.filter((u) => u.includes("/custom-exams")).length,
      1,
      "Opening AI tab triggers exactly one /custom-exams request",
    );

    // Switch back to Premade exams -> stays mounted with hidden=true, zero extra fetches
    const premadeBtn = findButtonByText(container, "Premade exams");
    await act(async () => {
      premadeBtn.click();
    });
    await flushEffects();

    const hiddenWorkspace = findAiWorkspace(container);
    assert.ok(hiddenWorkspace, "Switching to premade keeps .ai-workspace mounted");
    assert.equal(hiddenWorkspace, aiWorkspace, "Switching to premade preserves the exact mounted .ai-workspace node");
    assert.equal(hiddenWorkspace.hidden, true, ".ai-workspace has hidden=true when switched to premade");
    assert.equal(
      fetchRequests.filter((u) => u.includes("view=coverage")).length,
      1,
      "Switching away from AI tab does not trigger additional ?view=coverage requests",
    );
    assert.equal(
      fetchRequests.filter((u) => u.includes("/custom-exams")).length,
      1,
      "Switching away from AI tab does not trigger additional /custom-exams requests",
    );

    // Changing course prop while on premade resets AI activation so new course does not eagerly mount
    await act(async () => {
      root.render(React.createElement(Practice, makePracticeProps({ course: "public-health" })));
    });
    await flushEffects();

    assert.equal(
      findAiWorkspace(container),
      undefined,
      "Changing course prop while on premade resets AI activation and unmounts .ai-workspace",
    );
    assert.equal(
      fetchRequests.filter((u) => u.includes("public-health")).length,
      0,
      "Changing course prop while on premade triggers zero AI requests for the new course",
    );

    // Navigating to ?tool=ai via popstate mounts the builder for the new course
    miniLocation.setHref("http://localhost:3000/courses/public-health?view=practice&tool=ai");
    await act(async () => {
      miniWindow.dispatchEvent({ type: "popstate" });
    });
    await flushEffects();

    const popWorkspace = findAiWorkspace(container);
    assert.ok(popWorkspace, "popstate to ?tool=ai mounts .ai-workspace");
    assert.equal(popWorkspace.hidden, false, ".ai-workspace is visible after popstate to ?tool=ai");
    assert.equal(
      fetchRequests.filter((u) => u.includes("/api/finals/public-health") && u.includes("view=coverage")).length,
      1,
      "popstate to ?tool=ai fetches coverage once for the new course",
    );
    assert.equal(
      fetchRequests.filter((u) => u.includes("/api/finals/public-health/custom-exams")).length,
      1,
      "popstate to ?tool=ai fetches /custom-exams once for the new course",
    );

    await act(async () => {
      root.unmount();
    });
    miniDoc.body.removeChild(container);
  }

  // -------------------------------------------------------------------------
  // 3. Practice initial mount with ?tool=ai (and customOnly) mounts immediately
  // -------------------------------------------------------------------------
  {
    clearTrackers();
    miniLocation.setHref("http://localhost:3000/courses/pharmacokinetics?view=practice&tool=ai");
    const container = miniDoc.createElement("div");
    miniDoc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(React.createElement(Practice, makePracticeProps({ capabilities: aiCapabilities })));
    });
    await flushEffects();

    const aiWorkspace = findAiWorkspace(container);
    assert.ok(aiWorkspace && !aiWorkspace.hidden, "Practice with initialTool='ai' mounts visible .ai-workspace immediately");
    assert.equal(fetchRequests.filter((u) => u.includes("view=coverage")).length, 1);
    assert.equal(fetchRequests.filter((u) => u.includes("/custom-exams")).length, 1);

    await act(async () => {
      root.unmount();
    });
    miniDoc.body.removeChild(container);
  }

  // -------------------------------------------------------------------------
  // 4. Interactive GuestPractice lifecycle: zero /guest-ai & zero listGuestAI
  //    on premade -> click AI -> fetches once -> switch back preserves hidden ->
  //    course change resets -> popstate activates
  // -------------------------------------------------------------------------
  {
    clearTrackers();
    miniLocation.setHref("http://localhost:3000/courses/pharmacokinetics?view=practice");
    const container = miniDoc.createElement("div");
    miniDoc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(React.createElement(GuestPractice, makeGuestPracticeProps()));
    });
    await flushEffects();

    assert.equal(findAiWorkspace(container), undefined, "GuestPractice premade initial mount omits .ai-workspace");
    assert.equal(
      fetchRequests.filter((u) => u.includes("/guest-ai")).length,
      0,
      "GuestPractice premade initial mount triggers zero /guest-ai requests",
    );
    assert.equal(
      idbTracker.getStoreReads("guest-ai"),
      0,
      "GuestPractice premade initial mount triggers zero listGuestAI IndexedDB reads",
    );

    // Click AI exams -> mounts GuestAIExams, fetches /guest-ai once and reads guest-ai once
    const aiBtn = findButtonByText(container, "AI exams");
    await act(async () => {
      aiBtn.click();
    });
    await flushEffects();

    const aiWorkspace = findAiWorkspace(container);
    assert.ok(aiWorkspace, "Clicking AI exams in GuestPractice mounts .ai-workspace");
    assert.equal(aiWorkspace.hidden, false, "Guest .ai-workspace is visible when AI section is active");
    assert.equal(
      fetchRequests.filter((u) => u.includes("/guest-ai")).length,
      1,
      "Opening guest AI tab triggers exactly one /guest-ai request",
    );
    assert.equal(
      idbTracker.getStoreReads("guest-ai"),
      1,
      "Opening guest AI tab reads guest-ai IndexedDB store once via listGuestAI",
    );

    // Switch back to Premade exams -> stays mounted with hidden=true, zero extra fetches
    const premadeBtn = findButtonByText(container, "Premade exams");
    await act(async () => {
      premadeBtn.click();
    });
    await flushEffects();

    const hiddenWorkspace = findAiWorkspace(container);
    assert.ok(hiddenWorkspace, "Switching guest to premade keeps .ai-workspace mounted");
    assert.equal(hiddenWorkspace, aiWorkspace, "Switching guest to premade preserves the mounted .ai-workspace node");
    assert.equal(hiddenWorkspace.hidden, true, "Guest .ai-workspace has hidden=true on premade");
    assert.equal(
      fetchRequests.filter((u) => u.includes("/guest-ai")).length,
      1,
      "Switching away from guest AI tab triggers zero additional /guest-ai requests",
    );
    assert.equal(
      idbTracker.getStoreReads("guest-ai"),
      1,
      "Switching away from guest AI tab triggers zero additional guest-ai IndexedDB reads",
    );

    // Changing course prop while on premade resets AI activation
    await act(async () => {
      root.render(React.createElement(GuestPractice, makeGuestPracticeProps({ course: "public-health" })));
    });
    await flushEffects();

    assert.equal(
      findAiWorkspace(container),
      undefined,
      "Changing course prop in GuestPractice while on premade unmounts .ai-workspace",
    );
    assert.equal(
      fetchRequests.filter((u) => u.includes("public-health/guest-ai")).length,
      0,
      "Changing course prop in GuestPractice while on premade triggers zero /guest-ai requests for the new course",
    );

    // Navigating via popstate to ?view=practice&tool=ai mounts GuestAIExams
    miniLocation.setHref("http://localhost:3000/courses/public-health?view=practice&tool=ai");
    await act(async () => {
      miniWindow.dispatchEvent({ type: "popstate" });
    });
    await flushEffects();

    const popWorkspace = findAiWorkspace(container);
    assert.ok(popWorkspace && !popWorkspace.hidden, "Guest popstate to ?tool=ai mounts visible .ai-workspace");
    assert.equal(
      fetchRequests.filter((u) => u.includes("/api/finals/public-health/guest-ai")).length,
      1,
      "Guest popstate to ?tool=ai fetches /guest-ai once for the new course",
    );
    assert.equal(
      idbTracker.getStoreReads("guest-ai"),
      2,
      "Guest popstate to ?tool=ai reads guest-ai IndexedDB store once for the new course",
    );

    await act(async () => {
      root.unmount();
    });
    miniDoc.body.removeChild(container);
  }

  // -------------------------------------------------------------------------
  // 5. GuestPractice initial mount with initialSection="ai" mounts immediately
  // -------------------------------------------------------------------------
  {
    clearTrackers();
    miniLocation.setHref("http://localhost:3000/courses/pharmacokinetics?view=practice&tool=ai");
    const container = miniDoc.createElement("div");
    miniDoc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(React.createElement(GuestPractice, makeGuestPracticeProps({ initialSection: "ai" })));
    });
    await flushEffects();

    const aiWorkspace = findAiWorkspace(container);
    assert.ok(aiWorkspace && !aiWorkspace.hidden, "GuestPractice with initialSection='ai' mounts visible .ai-workspace immediately");
    assert.equal(fetchRequests.filter((u) => u.includes("/guest-ai")).length, 1);
    assert.equal(idbTracker.getStoreReads("guest-ai"), 1);

    await act(async () => {
      root.unmount();
    });
    miniDoc.body.removeChild(container);
  }

  console.log("Lazy AI exam builder mount checks passed.");
} finally {
  globalThis.fetch = originalFetch;
}
