import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: "@",
        replacement: rootDir,
      },
      {
        find: /^next\/navigation$/,
        replacement: fileURLToPath(
          new URL("./test/stubs/next-navigation.ts", import.meta.url),
        ),
      },
      {
        find: /^cloudflare:workers$/,
        replacement: fileURLToPath(
          new URL("./test/stubs/cloudflare-workers.ts", import.meta.url),
        ),
      },
    ],
  },
  test: {
    environment: "happy-dom",
    setupFiles: ["./test/setup.ts"],
    css: {
      modules: {
        classNameStrategy: "non-scoped",
      },
    },
    include: ["**/*.test.{ts,tsx}"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.next/**",
      "**/.vinext/**",
      "**/.wrangler/**",
      "**/coverage/**",
      "**/outputs/**",
      "**/work/**",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage",
      include: [
        "components/**/*.{ts,tsx}",
        "lib/**/*.{ts,tsx}",
        "worker/**/*.{ts,tsx}",
      ],
      exclude: [
        "**/*.test.{ts,tsx}",
        "**/*.d.ts",
        "test/**",
      ],
      thresholds: {
        "components/finals/ObjectivesMatrix.tsx": {
          lines: 70,
          statements: 65,
        },
        "components/finals/PremadePicker.tsx": {
          lines: 55,
          statements: 55,
        },
        "components/finals/Bookshelf.tsx": {
          lines: 50,
          statements: 50,
        },
        "components/ui/scroll-region.tsx": {
          lines: 95,
          statements: 95,
        },
        "components/ui/native-modal-dialog.tsx": {
          lines: 45,
          statements: 45,
        },
        "components/ui/status-announcer.tsx": {
          lines: 30,
          statements: 30,
        },
        "components/chat/markdown-blocks.ts": {
          lines: 85,
          statements: 85,
        },
        "lib/finals/course-view.ts": {
          lines: 95,
          statements: 95,
        },
      },
    },
  },
});
