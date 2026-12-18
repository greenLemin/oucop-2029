import { prepareStudyOcr } from "./scripts/prepare-study-ocr.mjs";
import { courseData } from "./scripts/vite/course-data";
import vinext from "vinext";
import { defineConfig, type Plugin } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

let ocrReady: Promise<unknown> | undefined;

function ensureStudyOcr() {
  if (!ocrReady) {
    ocrReady = prepareStudyOcr().catch((error) => {
      ocrReady = undefined;
      throw error;
    });
  }
  return ocrReady;
}

const VIRTUAL_PDFJS_ID = "\0ssr-stub:extraction-reader";
const VIRTUAL_PDFJS_WORKER_URL_ID = "\0ssr-stub:extraction-worker-url";
const VIRTUAL_PDFJS_SUBPATH_PREFIX = "\0ssr-stub:extraction-subpath:";
const VIRTUAL_TESSERACT_ID = "\0ssr-stub:extraction-ocr";

function isServerBuildEnvironment(name?: string): boolean {
  return name === "ssr" || name === "rsc";
}

function ssrExtractionStubs(): Plugin {
  return {
    name: "ssr-extraction-stubs",
    enforce: "pre",
    apply: "build",
    resolveId: {
      filter: { id: /^(?:pdfjs-dist(?:\/.*)?|tesseract\.js(?:\/.*)?)$/ },
      handler(source) {
        if (!isServerBuildEnvironment(this.environment?.name)) return;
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

export default defineConfig({
  plugins: [
    {
      name: "prepare-study-ocr",
      async buildStart() {
        await ensureStudyOcr();
      },
      async configureServer() {
        await ensureStudyOcr();
      },
    },
    courseData(),
    ssrExtractionStubs(),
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
