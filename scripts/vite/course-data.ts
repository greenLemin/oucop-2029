import { brotliCompressSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { finalObjectives } from "../../lib/finals/final-scope";
import type { CourseData } from "../../lib/finals/types";

const catalogCourseIds = [
  "pharmacy-practice-iii",
  "pharmacokinetics",
  "pharmaceutical-biotechnology",
  "pharmaceutical-care-i-health-module",
  "public-health-policy",
  "principles-of-drug-action-ii",
] as const;

function buildCatalogMeta(includeInactive: boolean) {
  const entries = catalogCourseIds.map((id) => {
    if (!includeInactive && id === "public-health-policy") {
      return [id, { exams: 0, documentCount: 0, objectives: 0, documents: [] }] as const;
    }
    const filePath = fileURLToPath(new URL(`../../data/${id}.json`, import.meta.url));
    const data = JSON.parse(readFileSync(filePath, "utf8")) as CourseData;
    return [id, {
      exams: Object.keys(data.exams).length,
      documentCount: data.documents.length,
      objectives: finalObjectives(data).length,
      documents: data.documents.map(({ id: documentId, title }) => ({ id: documentId, title })),
    }] as const;
  });
  return Object.fromEntries(entries);
}

export interface CourseDataPluginOptions {
  includeInactiveCourses?: boolean;
}

const emptyCourseDataModule =
  "export default { documents: [], pages: [], objectives: [], exams: {}, drills: [] };";

// Pack the original catalog losslessly for Workers. Decode each data file only
// when that course is first opened. Browser builds keep Vite's JSON loader.
export function courseData(options: CourseDataPluginOptions = {}): Plugin {
  return {
    name: "finals-course-data",
    enforce: "pre",
    apply: "build",
    load(id) {
      if (this.environment.name !== "rsc") return;
      const includeInactive = options.includeInactiveCourses ?? process.env.INCLUDE_INACTIVE_COURSES === "1";
      const cleanId = id.split("?")[0].replace(/\\/g, "/");
      if (/\/lib\/finals\/catalog-meta\.ts$/.test(cleanId)) {
        const meta = JSON.stringify(buildCatalogMeta(includeInactive));
        return {
          code: `export const courseMeta = ${meta};
export function findCourseMeta(id) {
  return Object.hasOwn(courseMeta, id) ? courseMeta[id] : undefined;
}`,
          map: null,
          meta: { vite: { lang: "js" } },
        };
      }
      if (!/\/data\/(?:pharm[\w-]+|principles-of-drug-action-ii|public-health-policy|edition-pages)\.json\?course-data$/.test(id)) return;
      if (!includeInactive && /\/data\/public-health-policy\.json\?course-data$/.test(id)) {
        return { code: emptyCourseDataModule, map: null, meta: { vite: { lang: "js" } } };
      }
      const packed = brotliCompressSync(JSON.stringify(JSON.parse(readFileSync(id.split("?")[0], "utf8")))).toString("base64");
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
