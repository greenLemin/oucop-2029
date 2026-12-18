import "./scripts/prepare-study-ocr.mjs";
import { courseData } from "./scripts/vite/course-data";
import vinext from "vinext";
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [
    courseData(),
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
