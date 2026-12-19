import { readFile } from "node:fs/promises";

/** Serve the catalog read RPC from local course JSON for Miniflare fixtures. */
export async function courseQuestionBank(course, version = null) {
  try {
    const data = JSON.parse(
      await readFile(
        new URL(`../data/${course}.json`, import.meta.url),
        "utf8",
      ),
    );
    if (version) {
      return {
        exams: data.exams?.[version] ? { [version]: data.exams[version] } : {},
        drills: [],
      };
    }
    return { exams: data.exams ?? {}, drills: data.drills ?? [] };
  } catch {
    return { exams: {}, drills: [] };
  }
}
