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
          rpc(name) {
            if (name === "admit_ai_call") {
              const outcome = globalThis.__mockAdmission ?? { admitted: true };
              return Promise.resolve({ data: outcome, error: null });
            }
            return Promise.resolve({ data: null, error: null });
          },
          from(table) {
            return {
              select() {
                return {
                  eq() {
                    if (table === "courses") {
                      return { maybeSingle: async () => ({ data: { manifest: globalThis.__mockManifest ?? "m1", revision: globalThis.__mockRevision ?? "r1" }, error: null }) };
                    }
                    if (table === "documents") {
                      return Promise.resolve({
                        data: globalThis.__mockDocuments ?? [{ id: "practice-v1-key", sha256: "abc", pages: 1 }],
                        error: null,
                      });
                    }
                    return {
                      order() {
                        return {
                          order() {
                            return {
                              range: async () => ({ data: globalThis.__mockKeyPages, error: null }),
                            };
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        });
      `,
    };
  }
  return nextLoad(url, context);
}
