import "./scripts/prepare-study-ocr.mjs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { courseData } from "./scripts/vite/course-data";
import { chatMarkdownStubCode } from "./scripts/vite/chat-markdown-stub";
import vinext from "vinext";
import { defineConfig, type Plugin } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

const CHAT_MARKDOWN_FALLBACK_MODULE_PATH = fileURLToPath(
  new URL("./components/chat/ChatMarkdownFallback.tsx", import.meta.url),
);

const VIRTUAL_PDFJS_ID = "\0ssr-stub:extraction-reader";
const VIRTUAL_PDFJS_WORKER_URL_ID = "\0ssr-stub:extraction-worker-url";
const VIRTUAL_PDFJS_SUBPATH_PREFIX = "\0ssr-stub:extraction-subpath:";
const VIRTUAL_TESSERACT_ID = "\0ssr-stub:extraction-ocr";
const VIRTUAL_OFFICE_WORKER_ID = "\0ssr-stub:extraction-office-worker";
const VIRTUAL_EXTRACT_MODULE_ID = "\0ssr-stub:extraction-module";
const VIRTUAL_OFFICE_ARCHIVE_ID = "\0ssr-stub:extraction-office-archive";
const VIRTUAL_FFLATE_ID = "\0ssr-stub:extraction-fflate";
const VIRTUAL_REACT_MARKDOWN_ID = "\0ssr-stub:chat-react-markdown";
const VIRTUAL_CHAT_MARKDOWN_MODULE_ID = "\0ssr-stub:chat-markdown-module";
const VIRTUAL_CHAT_PLUGIN_NOOP_ID = "\0ssr-stub:chat-plugin-noop";
const VIRTUAL_CHAT_CSS_NOOP_ID = "\0ssr-stub:chat-css-noop";
const VIRTUAL_EXAM_CALCULATOR_ID = "\0ssr-stub:exam-calculator";

const CHAT_PLUGIN_STUB_IDS = new Set([
  "remark-gfm",
  "remark-math",
  "rehype-katex",
  "rehype-highlight",
]);

const CHAT_CSS_STUB_IDS = new Set([
  "katex/dist/katex.min.css",
  "highlight.js/styles/github.css",
]);

function isServerBuildEnvironment(name?: string): boolean {
  return name === "ssr" || name === "rsc";
}

function ssrChatRendererStubs(): Plugin {
  return {
    name: "ssr-chat-renderer-stubs",
    enforce: "pre",
    apply: "build",
    resolveId: {
      filter: {
        id: /^(?:\.\/ChatMarkdown|\.\/QuizText|react-markdown|remark-gfm|remark-math|rehype-katex|rehype-highlight|katex\/dist\/katex\.min\.css|highlight\.js\/styles\/github\.css)$/,
      },
      handler(source, importer) {
        if (!isServerBuildEnvironment(this.environment?.name)) return;
        if (
          (source === "./ChatMarkdown" || source === "./QuizText") &&
          importer?.replace(/\\/g, "/").endsWith("/components/chat/LazyChatMarkdown.tsx")
        ) {
          return VIRTUAL_CHAT_MARKDOWN_MODULE_ID;
        }
        if (source === "react-markdown") return VIRTUAL_REACT_MARKDOWN_ID;
        if (CHAT_PLUGIN_STUB_IDS.has(source)) return VIRTUAL_CHAT_PLUGIN_NOOP_ID;
        if (CHAT_CSS_STUB_IDS.has(source)) return VIRTUAL_CHAT_CSS_NOOP_ID;
      },
    },
    load: {
      filter: { id: /^\0ssr-stub:chat-/ },
      handler(id) {
        if (!isServerBuildEnvironment(this.environment?.name)) return;
        if (id === VIRTUAL_CHAT_MARKDOWN_MODULE_ID) {
          return {
            code: chatMarkdownStubCode(CHAT_MARKDOWN_FALLBACK_MODULE_PATH),
            map: null,
          };
        }
        if (id === VIRTUAL_REACT_MARKDOWN_ID) {
          return {
            code: `export default function ReactMarkdown({ children }) {
  return children ?? null;
}
`,
            map: null,
          };
        }
        if (id === VIRTUAL_CHAT_PLUGIN_NOOP_ID) {
          return {
            code: `export default function noopPlugin() {}
`,
            map: null,
          };
        }
        if (id === VIRTUAL_CHAT_CSS_NOOP_ID) {
          return {
            code: `export default "";\n`,
            map: null,
          };
        }
      },
    },
  };
}

function ssrExtractionStubs(): Plugin {
  return {
    name: "ssr-extraction-stubs",
    enforce: "pre",
    apply: "build",
    resolveId: {
      filter: {
        id: /^(?:pdfjs-dist(?:\/.*)?|tesseract\.js(?:\/.*)?|fflate(?:\/.*)?|\.{1,2}\/.*office-extract\.worker(?:\.ts)?\?worker|\.\/extract(?:\.ts)?|\.\/office-archive(?:\.ts)?)$/,
      },
      handler(source, importer) {
        if (!isServerBuildEnvironment(this.environment?.name)) return;
        const normalizedImporter = importer?.replace(/\\/g, "/");
        if (
          (source === "./extract" || source === "./extract.ts") &&
          normalizedImporter?.endsWith("/components/chat/ChatDesk.tsx")
        ) {
          return VIRTUAL_EXTRACT_MODULE_ID;
        }
        if (
          (source === "./office-archive" || source === "./office-archive.ts") &&
          normalizedImporter?.includes("/components/chat/")
        ) {
          return VIRTUAL_OFFICE_ARCHIVE_ID;
        }
        if (source === "fflate" || source.startsWith("fflate/")) {
          return VIRTUAL_FFLATE_ID;
        }
        if (
          source.endsWith("office-extract.worker?worker") ||
          source.endsWith("office-extract.worker.ts?worker")
        ) {
          return VIRTUAL_OFFICE_WORKER_ID;
        }
        if (source === "pdfjs-dist") return VIRTUAL_PDFJS_ID;
        if (
          source === "pdfjs-dist/build/pdf.worker.min.mjs?url" ||
          (source.startsWith("pdfjs-dist/") && source.endsWith("?url"))
        ) {
          return VIRTUAL_PDFJS_WORKER_URL_ID;
        }
        if (source.startsWith("pdfjs-dist/")) {
          return VIRTUAL_PDFJS_SUBPATH_PREFIX + source.slice("pdfjs-dist/".length);
        }
        if (source === "tesseract.js" || source.startsWith("tesseract.js/")) {
          return VIRTUAL_TESSERACT_ID;
        }
      },
    },
    load: {
      filter: { id: /^\0ssr-stub:extraction-/ },
      handler(id) {
        if (!isServerBuildEnvironment(this.environment?.name)) return;
        if (id === VIRTUAL_OFFICE_WORKER_ID) {
          return {
            code: `export default function OfficeExtractWorker() {
  throw new Error("office-extract.worker is only available in the browser");
}
`,
            map: null,
          };
        }
        if (id === VIRTUAL_EXTRACT_MODULE_ID) {
          return {
            code: `export async function uploadExtraction() {
  throw new Error("chat extraction is only available in the browser");
}
export async function videoDuration() {
  throw new Error("videoDuration is only available in the browser");
}
`,
            map: null,
          };
        }
        if (id === VIRTUAL_OFFICE_ARCHIVE_ID) {
          return {
            code: `export function extractOfficeXmlEntries() {
  throw new Error("office-archive is only available in the browser");
}
`,
            map: null,
          };
        }
        if (id === VIRTUAL_FFLATE_ID) {
          return {
            code: `export function unzipSync() {
  throw new Error("archive extraction is only available in the browser");
}
export function strFromU8() {
  throw new Error("archive extraction is only available in the browser");
}
`,
            map: null,
          };
        }
        if (id === VIRTUAL_PDFJS_ID) {
          return {
            code: `export const GlobalWorkerOptions = { workerSrc: "" };
export function getDocument() {
  throw new Error("pdfjs-dist is only available in the browser");
}
`,
            map: null,
          };
        }
        if (id === VIRTUAL_PDFJS_WORKER_URL_ID) {
          return {
            code: `export default "";\n`,
            map: null,
          };
        }
        if (id.startsWith(VIRTUAL_PDFJS_SUBPATH_PREFIX)) {
          return {
            code: `export default {};\n`,
            map: null,
          };
        }
        if (id === VIRTUAL_TESSERACT_ID) {
          return {
            code: `export function createWorker() {
  throw new Error("tesseract.js is only available in the browser");
}
`,
            map: null,
          };
        }
      },
    },
  };
}

function ssrExamCalculatorStub(): Plugin {
  return {
    name: "ssr-exam-calculator-stub",
    enforce: "pre",
    apply: "build",
    resolveId: {
      filter: {
        id: /^\.\/ExamCalculator(?:\.tsx)?$/,
      },
      handler(source, importer) {
        if (!isServerBuildEnvironment(this.environment?.name)) return;
        if (
          (source === "./ExamCalculator" || source === "./ExamCalculator.tsx") &&
          importer?.replace(/\\/g, "/").endsWith("/components/finals/Exam.tsx")
        ) {
          return VIRTUAL_EXAM_CALCULATOR_ID;
        }
      },
    },
    load: {
      filter: { id: /^\0ssr-stub:exam-calculator$/ },
      handler(id) {
        if (!isServerBuildEnvironment(this.environment?.name)) return;
        if (id === VIRTUAL_EXAM_CALCULATOR_ID) {
          return {
            code: `export default function ExamCalculator() {
  return null;
}
`,
            map: null,
          };
        }
      },
    },
  };
}

const SAFE_VERSION_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const HEX_SHA_RE = /^[0-9a-fA-F]{7,40}$/;

function normalizeAppVersion(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (HEX_SHA_RE.test(trimmed)) {
    return trimmed.slice(0, 7).toLowerCase();
  }
  return SAFE_VERSION_RE.test(trimmed) ? trimmed : null;
}

function resolveAppVersion(): string {
  const fromEnv = normalizeAppVersion(process.env.APP_VERSION);
  if (fromEnv) return fromEnv;
  try {
    const gitSha = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const normalized = normalizeAppVersion(gitSha);
    if (normalized) return normalized;
  } catch {
    // Fall back to CI environment SHA or "dev" when git metadata is unavailable.
  }
  return normalizeAppVersion(process.env.GITHUB_SHA) ?? "dev";
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(resolveAppVersion()),
  },
  plugins: [
    // Public Health is hidden only in the chooser. Existing links, attempts,
    // PDFs and course-scoped AI still need its metadata in the Worker.
    courseData({ includeInactiveCourses: true }),
    ssrExtractionStubs(),
    ssrChatRendererStubs(),
    ssrExamCalculatorStub(),
    vinext(),
    cloudflare({
      viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
      inspectorPort: false,
    }),
    {
      name: "exclude-local-credentials",
      apply: "build",
      enforce: "post",
      generateBundle: {
        order: "post",
        handler(_, bundle) {
          // Local preview values belong only in the gitignored project root.
          delete bundle[".dev.vars"];
        },
      },
    },
  ],
});
