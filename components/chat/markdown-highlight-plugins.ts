"use client";

import type { Element, ElementContent, Root } from "hast";
import { toText } from "hast-util-to-text";
import bash from "highlight.js/lib/languages/bash";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import r from "highlight.js/lib/languages/r";
import sql from "highlight.js/lib/languages/sql";
import "highlight.js/styles/github.css";
import { createLowlight } from "lowlight";
import { visit } from "unist-util-visit";
import type { VFile } from "vfile";

const HLJS_CLASS = "hljs";
const HLJS_PREFIX = "hljs-";

const lowlight = createLowlight({
  plaintext,
  python,
  r,
  sql,
  json,
  bash,
  markdown,
  javascript,
});

lowlight.registerAlias({
  python: ["py"],
  javascript: ["js"],
  bash: ["sh", "shell"],
  markdown: ["md"],
  plaintext: ["txt", "text"],
});

function extractCodeLanguage(node: Element): false | string | undefined {
  const list = node.properties?.className;
  if (!Array.isArray(list)) {
    return undefined;
  }

  let name: string | undefined;
  for (const item of list) {
    const value = String(item);
    if (value === "no-highlight" || value === "nohighlight") {
      return false;
    }
    if (!name && value.startsWith("lang-")) {
      name = value.slice(5);
    } else if (!name && value.startsWith("language-")) {
      name = value.slice(9);
    }
  }

  return name;
}

export function rehypeHighlight() {
  return function transform(tree: Root, file: VFile): void {
    void file;
    visit(tree, "element", (node, index, parent) => {
      void index;
      if (
        node.tagName !== "code" ||
        !parent ||
        parent.type !== "element" ||
        parent.tagName !== "pre"
      ) {
        return;
      }

      const rawLang = extractCodeLanguage(node);
      if (rawLang === false || !rawLang) {
        return;
      }

      const lang = rawLang.toLowerCase();
      if (!lowlight.registered(lang)) {
        return;
      }

      const text = toText(node, { whitespace: "pre" });
      let result: Root;
      try {
        result = lowlight.highlight(lang, text, { prefix: HLJS_PREFIX });
      } catch {
        return;
      }

      const props = node.properties ?? (node.properties = {});
      if (!Array.isArray(props.className)) {
        props.className = [];
      }
      if (!props.className.includes(HLJS_CLASS)) {
        props.className.unshift(HLJS_CLASS);
      }

      if (result.children.length > 0) {
        node.children = result.children as ElementContent[];
      }
    });
  };
}
