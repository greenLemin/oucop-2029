import { brotliCompressSync } from "node:zlib";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";
import courseStatus from "../../lib/finals/course-status.json";

const COURSE_IDS = new Set<string>(courseStatus.courseIds);
const INACTIVE_COURSE_IDS = new Set<string>(courseStatus.inactiveCourseIds);

export interface CourseDataPluginOptions {
  includeInactiveCourses?: boolean;
}

const emptyCourseDataModule =
  "export default { documents: [], pages: [], objectives: [], exams: {}, drills: [], examMeta: {}, inactive: true };";

const emptyEditionsModule = "export default {};";

type RawCourseJson = {
  documents?: unknown[];
  objectives?: unknown[];
  finalScope?: unknown;
  exams?: Record<string, { fields?: unknown[] }[]>;
};

function slimCoursePayload(raw: RawCourseJson) {
  const examMeta = Object.fromEntries(
    Object.entries(raw.exams ?? {}).map(([version, questions]) => [
      version,
      {
        total: questions.length,
        written: questions.filter((question) => Boolean(question.fields?.length)).length,
      },
    ]),
  );
  return {
    documents: raw.documents ?? [],
    pages: [],
    objectives: raw.objectives ?? [],
    exams: {},
    drills: [],
    examMeta,
    ...(raw.finalScope !== undefined ? { finalScope: raw.finalScope } : {}),
  };
}

// Pack slim course metadata losslessly for Workers. Questions, drills, and pages
// are loaded on demand from Supabase Postgres. Browser and Node builds keep the
// full local JSON files.
export function courseData(options: CourseDataPluginOptions = {}): Plugin {
  return {
    name: "finals-course-data",
    enforce: "pre",
    apply: "build",
    load(id) {
      if (this.environment.name !== "rsc") return;
      const match = /\/data\/([^/]+)\.json\?course-data$/.exec(id.replaceAll("\\", "/"));
      if (!match) return;
      const slug = match[1];
      if (slug === "edition-pages") {
        return { code: emptyEditionsModule, map: null, meta: { vite: { lang: "js" } } };
      }
      if (!COURSE_IDS.has(slug)) return;
      const includeInactive = options.includeInactiveCourses ?? process.env.INCLUDE_INACTIVE_COURSES === "1";
      if (!includeInactive && INACTIVE_COURSE_IDS.has(slug)) {
        return { code: emptyCourseDataModule, map: null, meta: { vite: { lang: "js" } } };
      }
      const raw = JSON.parse(readFileSync(id.split("?")[0], "utf8")) as RawCourseJson;
      const packed = brotliCompressSync(JSON.stringify(slimCoursePayload(raw))).toString("base64");
      return {code: `import {brotliDecompressSync} from "node:zlib";
        import {Buffer} from "node:buffer";
        let data;
        function get(){return data ??= JSON.parse(brotliDecompressSync(Buffer.from("${packed}","base64")).toString("utf8"))}
        export default new Proxy({}, {
          get:(_,key)=>get()[key], ownKeys:()=>Reflect.ownKeys(get()),
          has:(_,key)=>key in get(),
          getOwnPropertyDescriptor:(_,key)=>Object.getOwnPropertyDescriptor(get(),key)
        });`, map:null, meta:{vite:{lang:"js"}}};
    },
    resolveId(source, importer) {
      if (this.environment.name !== "rsc" || !importer || !source.includes("/data/") || !source.endsWith(".json") || source.endsWith("calculation-templates.json")) return;
      return this.resolve(source, importer, {skipSelf:true}).then(result => result ? result.id + "?course-data" : null);
    },
  };
}
