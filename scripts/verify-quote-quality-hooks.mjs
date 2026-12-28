export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    return {
      url: "data:text/javascript,export const env = (globalThis.__mockEnv ??= { OU_LITELLM_BASE_URL: 'https://mock.litellm.invalid' });",
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.endsWith("/db/index.ts")) {
    return {
      format: "module",
      shortCircuit: true,
      source: `
        export const study = {
          prepare(sql) {
            return {
              bind(...args) {
                return {
                  all: async () => {
                    if (sql.includes("finals_question_corrections")) {
                      const course = args[0];
                      const rows = (globalThis.__mockCorrections ?? []).filter((row) => row.course === course);
                      return { results: rows };
                    }
                    return { results: [] };
                  },
                  first: async () => null,
                  run: async () => ({ success: true }),
                };
              },
            };
          },
        };
        export const database = () => ({
          rpc(name, params = {}) {
            const run = () => {
              if (name === "admit_ai_call") {
                const outcome = globalThis.__mockAdmission ?? { admitted: true };
                return Promise.resolve({ data: outcome, error: null });
              }
              if (name === "corpus_pages_by_keys") {
                globalThis.__mockPageReads = (globalThis.__mockPageReads ?? 0) + 1;
                const keys = new Set((params.page_keys ?? []).map((k) => k.documentId + ":" + k.page));
                const rows = (globalThis.__mockKeyPages ?? [])
                  .filter((row) => keys.has(row.documentId + ":" + row.page))
                  .map((row) => ({
                    document_id: row.documentId,
                    page: row.page,
                    purpose: row.purpose,
                    body: row.text,
                  }));
                return Promise.resolve({ data: rows, error: null });
              }
              if (name === "search_course_pages") {
                const allowed = Array.isArray(params.allowed_purposes) ? new Set(params.allowed_purposes) : null;
                const rows = (globalThis.__mockKeyPages ?? [])
                  .filter((row) => !allowed || allowed.has(row.purpose))
                  .map((row) => ({
                    document_id: row.documentId,
                    page: row.page,
                    purpose: row.purpose,
                    body: row.text,
                    score: 1,
                  }));
                return Promise.resolve({ data: rows, error: null });
              }
              return Promise.resolve({ data: null, error: null });
            };
            const builder = {
              abortSignal() { return builder; },
              then(resolve, reject) { return run().then(resolve, reject); },
            };
            return builder;
          },
          from(table) {
            const filters = [];
            const matchingPages = () => {
              return (globalThis.__mockKeyPages ?? [])
                .filter((row) => filters.every(([column, op, value]) => {
                  const actual = column === "document_id" ? row.documentId
                    : column === "page" ? row.page
                    : column === "purpose" ? row.purpose
                    : undefined;
                  if (actual === undefined) return true;
                  return op === "eq" ? actual === value : Array.isArray(value) && value.includes(actual);
                }))
                .map((row) => ({
                  document_id: row.documentId,
                  page: row.page,
                  purpose: row.purpose,
                  body: row.text,
                }));
            };
            const builder = {
              select() { return builder; },
              eq(column, value) { filters.push([column, "eq", value]); return builder; },
              in(column, values) { filters.push([column, "in", values]); return builder; },
              order() { return builder; },
              range() { return builder; },
              abortSignal() { return builder; },
              maybeSingle: async () => {
                if (table === "courses") {
                  return {
                    data: {
                      manifest: globalThis.__mockManifest ?? "m1",
                      revision: globalThis.__mockRevision ?? "r1",
                    },
                    error: null,
                  };
                }
                if (table === "documents") {
                  return { data: globalThis.__mockDocuments ?? [{ id: "practice-v1-key", sha256: "abc", pages: 1 }], error: null };
                }
                if (table === "pages") {
                  globalThis.__mockPageReads = (globalThis.__mockPageReads ?? 0) + 1;
                  return { data: matchingPages()[0] ?? null, error: null };
                }
                return { data: null, error: null };
              },
              then(resolve, reject) {
                if (table === "courses") {
                  const inFilter = filters.find(([col, op]) => col === "id" && op === "in");
                  const eqFilter = filters.find(([col, op]) => col === "id" && op === "eq");
                  const ids = inFilter ? inFilter[2] : eqFilter ? [eqFilter[2]] : ["test-course"];
                  const rows = ids.map((id) => ({
                    id,
                    manifest: globalThis.__mockManifest ?? "m1",
                    revision: globalThis.__mockRevision ?? "r1",
                  }));
                  return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
                }
                if (table === "documents") {
                  return Promise.resolve({
                    data: globalThis.__mockDocuments ?? [{ id: "practice-v1-key", sha256: "abc", pages: 1 }],
                    error: null,
                  }).then(resolve, reject);
                }
                if (table === "pages") {
                  globalThis.__mockPageReads = (globalThis.__mockPageReads ?? 0) + 1;
                  return Promise.resolve({ data: matchingPages(), error: null }).then(resolve, reject);
                }
                return Promise.resolve({ data: [], error: null }).then(resolve, reject);
              },
            };
            return builder;
          },
        });
      `,
    };
  }
  return nextLoad(url, context);
}
