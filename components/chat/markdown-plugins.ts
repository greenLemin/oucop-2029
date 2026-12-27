"use client";

import { useEffect, useState } from "react";

export type MathPlugins = typeof import("./markdown-math-plugins");
export type HighlightPlugins = typeof import("./markdown-highlight-plugins");

type MathPluginsLoader = () => Promise<MathPlugins>;
type HighlightPluginsLoader = () => Promise<HighlightPlugins>;

// Matches display math ($$), inline math ($...$ on a single line), or LaTeX \( / \[ delimiters,
// while ignoring escaped \$ signs and lone currency values like "$25".
const MATH_SYNTAX_RE =
  /(?<!\\)\$\$|(?<!\\)\$(?!\$)[^$\n]+?(?<!\\)\$|(?<!\\)\\[([]/;

// Matches CommonMark/GFM fenced code blocks using 3+ backticks or 3+ tildes at line start
// (optionally indented or inside blockquotes).
const FENCED_CODE_BLOCK_RE = /(?:^|\n)[ \t>]*(?:`{3,}|~{3,})/;

export function hasMathSyntax(text: string): boolean {
  if (!text) return false;
  return MATH_SYNTAX_RE.test(text);
}

export function hasFencedCodeBlock(text: string): boolean {
  if (!text) return false;
  return FENCED_CODE_BLOCK_RE.test(text);
}

const defaultLoadMathPlugins: MathPluginsLoader = () =>
  import("./markdown-math-plugins");
const defaultLoadHighlightPlugins: HighlightPluginsLoader = () =>
  import("./markdown-highlight-plugins");

let mathPluginsLoader: MathPluginsLoader = defaultLoadMathPlugins;
let mathPlugins: MathPlugins | null = null;
let mathPluginsPromise: Promise<MathPlugins> | null = null;

let highlightPluginsLoader: HighlightPluginsLoader =
  defaultLoadHighlightPlugins;
let highlightPlugins: HighlightPlugins | null = null;
let highlightPluginsPromise: Promise<HighlightPlugins> | null = null;

export function getLoadedMathPlugins(): MathPlugins | null {
  return mathPlugins;
}

export function loadMathPlugins(): Promise<MathPlugins> {
  if (mathPlugins) {
    return Promise.resolve(mathPlugins);
  }
  if (!mathPluginsPromise) {
    mathPluginsPromise = mathPluginsLoader().then(
      (loaded) => {
        mathPlugins = loaded;
        return loaded;
      },
      (error) => {
        mathPluginsPromise = null;
        throw error;
      },
    );
  }
  return mathPluginsPromise;
}

export function getLoadedHighlightPlugins(): HighlightPlugins | null {
  return highlightPlugins;
}

export function loadHighlightPlugins(): Promise<HighlightPlugins> {
  if (highlightPlugins) {
    return Promise.resolve(highlightPlugins);
  }
  if (!highlightPluginsPromise) {
    highlightPluginsPromise = highlightPluginsLoader().then(
      (loaded) => {
        highlightPlugins = loaded;
        return loaded;
      },
      (error) => {
        highlightPluginsPromise = null;
        throw error;
      },
    );
  }
  return highlightPluginsPromise;
}

export function useMathPlugins(enabled: boolean): MathPlugins | null {
  const [plugins, setPlugins] = useState<MathPlugins | null>(() =>
    enabled ? getLoadedMathPlugins() : null,
  );
  const resolved = enabled ? (plugins ?? getLoadedMathPlugins()) : null;

  useEffect(() => {
    if (!enabled || resolved) return;
    let active = true;
    void loadMathPlugins().then(
      (loaded) => {
        if (active) setPlugins(loaded);
      },
      () => {
        // Keep rendering core Markdown if the optional math chunk fails to load.
      },
    );
    return () => {
      active = false;
    };
  }, [enabled, resolved]);

  return resolved;
}

export function useHighlightPlugins(enabled: boolean): HighlightPlugins | null {
  const [plugins, setPlugins] = useState<HighlightPlugins | null>(() =>
    enabled ? getLoadedHighlightPlugins() : null,
  );
  const resolved = enabled ? (plugins ?? getLoadedHighlightPlugins()) : null;

  useEffect(() => {
    if (!enabled || resolved) return;
    let active = true;
    void loadHighlightPlugins().then(
      (loaded) => {
        if (active) setPlugins(loaded);
      },
      () => {
        // Keep rendering core Markdown if the optional highlight chunk fails to load.
      },
    );
    return () => {
      active = false;
    };
  }, [enabled, resolved]);

  return resolved;
}

/** @internal Test hook to inspect and control dynamic math plugin loading. */
export function __setMathPluginsLoaderForTests(
  loader: MathPluginsLoader | null,
): void {
  mathPluginsLoader = loader ?? defaultLoadMathPlugins;
  mathPlugins = null;
  mathPluginsPromise = null;
}

/** @internal Test hook to inspect and control dynamic highlight plugin loading. */
export function __setHighlightPluginsLoaderForTests(
  loader: HighlightPluginsLoader | null,
): void {
  highlightPluginsLoader = loader ?? defaultLoadHighlightPlugins;
  highlightPlugins = null;
  highlightPluginsPromise = null;
}
