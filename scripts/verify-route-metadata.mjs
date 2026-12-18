import fs from "node:fs";
import path from "node:path";

const appDir = path.resolve(process.cwd(), "app");

function findPageFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findPageFiles(fullPath));
    } else if (entry.isFile() && entry.name === "page.tsx") {
      results.push(fullPath);
    }
  }
  return results.sort();
}

const pageFiles = findPageFiles(appDir);
if (pageFiles.length === 0) {
  console.error("No app/**/page.tsx files found.");
  process.exit(1);
}

const missing = [];
for (const file of pageFiles) {
  const rel = path.relative(process.cwd(), file);
  const content = fs.readFileSync(file, "utf8");
  const hasStaticMetadata = /export\s+const\s+metadata\b/.test(content) && /\btitle\s*:/.test(content);
  const hasGenerateMetadata = /export\s+(?:async\s+)?function\s+generateMetadata\b/.test(content);
  if (!hasStaticMetadata && !hasGenerateMetadata) {
    missing.push(rel);
  }
}

if (missing.length > 0) {
  console.error("The following App Router pages are missing a metadata (with title) or generateMetadata export:");
  for (const rel of missing) {
    console.error(`  - ${rel}`);
  }
  process.exit(1);
}

console.log(`Verified route metadata exports on all ${pageFiles.length} app/**/page.tsx routes.`);
