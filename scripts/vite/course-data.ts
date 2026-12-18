import { brotliCompressSync } from "node:zlib";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

// Pack the original catalog losslessly for Workers. Decode each data file only
// when that course is first opened. Browser builds keep Vite's JSON loader.
export function courseData(): Plugin {
  return {
    name: "finals-course-data",
    enforce: "pre",
    apply: "build",
    load(id) {
      if (this.environment.name !== "rsc" || !/\/data\/(?:pharm[\w-]+|principles-of-drug-action-ii|public-health-policy|edition-pages)\.json\?course-data$/.test(id)) return;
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
