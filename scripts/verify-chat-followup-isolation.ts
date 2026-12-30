import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

type MockPage = {
  course: string;
  document_id: string;
  page: number;
  purpose: "teaching" | "reference" | "formula" | "practice" | "key" | "noncontent";
  body: string;
  score?: number;
  semantic_similarity?: number | null;
};

type FixtureState = {
  courses: {
    id: string;
    title: string;
    manifest: string;
    revision: string;
    data: {
      documents: {
        id: string;
        title: string;
        file: string;
        bytes: number;
        sha256: string;
        pages: number;
        group: string;
        kind: string;
        relativePath: string;
      }[];
      pages: { documentId: string; page: number; text: string }[];
      objectives: unknown[];
      finalScope: { teaching: Record<string, boolean> };
    };
  }[];
  pages: MockPage[];
  embedInputs: string[][];
  exactPageCalls: { course: string; documentId: string; page: number }[];
  rpcCalls: { name: string; args: Record<string, unknown> }[];
  forcedSearchRows: MockPage[] | null;
};

const state: FixtureState = {
  courses: [],
  pages: [],
  embedInputs: [],
  exactPageCalls: [],
  rpcCalls: [],
  forcedSearchRows: null,
};

const globalFixture = globalThis as typeof globalThis & {
  __followUpIsolationFixture: FixtureState;
};
globalFixture.__followUpIsolationFixture = state;

const bundled = await build({
  stdin: {
    contents: `
      export { isTutorFollowUpPrompt, selectTutorFollowUpContext } from './lib/chat/runs';
      export { retrieveContext } from './lib/chat/retrieval';
      export {
        manifestDigest,
        retrieveWorkspaceCourseEvidence,
        retrieveWorkspaceMultiCourseEvidence,
      } from './lib/finals/corpus';
    `,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "followup-isolation-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: "workers-env",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^@\/lib\/finals\/catalog$/ }, () => ({
          path: "catalog",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
          if (
            args.importer.endsWith("/lib/finals/evidence.ts") ||
            args.importer.endsWith("/lib/finals/corpus.ts")
          ) {
            return { path: "catalog", namespace: "fixture" };
          }
          return undefined;
        });
        builder.onResolve(
          { filter: /^(?:@\/lib\/finals\/db|\.\/lib\/finals\/db|\.\.?\/(?:finals\/)?db)$/ },
          () => ({
            path: "finals-db",
            namespace: "fixture",
          }),
        );
        builder.onResolve({ filter: /^@\/db$/ }, () => ({
          path: "database",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({
          path: "admission",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^\.\/provider$/ }, (args) => {
          if (args.importer.endsWith("/lib/chat/retrieval.ts")) {
            return { path: "provider", namespace: "fixture" };
          }
          return undefined;
        });

        builder.onLoad({ filter: /^workers-env$/, namespace: "fixture" }, () => ({
          contents: `export const env = {};`,
          loader: "js",
        }));

        builder.onLoad({ filter: /^catalog$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__followUpIsolationFixture;
            export const courses = fixture().courses;
            export const activeCourses = fixture().courses;
            export const findCourse = (id) => {
              const course = fixture().courses.find((entry) => entry.id === id);
              return course ? { id: course.id, title: course.title, data: course.data } : undefined;
            };
            export const findActiveCourse = findCourse;
            export const findDocument = (data, id) => data.documents.find((document) => document.id === id);
            export const loadCourseExam = async () => undefined;
          `,
          loader: "js",
        }));

        builder.onLoad({ filter: /^finals-db$/, namespace: "fixture" }, () => ({
          contents: `
            export const config = {};
            export class FinalsError extends Error {
              constructor(message, status = 500) {
                super(message);
                this.status = status;
              }
            }
            export const isFinalsError = (err) => err instanceof FinalsError;
            export const bucket = () => ({
              async get() { return null; },
            });
            export const db = () => ({
              prepare(sql) {
                return {
                  sql,
                  args: [],
                  bind(...args) { this.args = args; return this; },
                  async all() { return { results: [] }; },
                };
              },
              async batch(statements) {
                return statements.map(() => ({ results: [] }));
              },
            });
          `,
          loader: "js",
        }));

        builder.onLoad({ filter: /^admission$/, namespace: "fixture" }, () => ({
          contents: `
            export async function admitProviderCall() { return { admitted: true }; }
            export async function releaseProviderCall() {}
            export async function admitGuestChatWrite() { return { admitted: true }; }
            export async function admitTutorAccountWrite() { return { admitted: true }; }
          `,
          loader: "js",
        }));

        builder.onLoad({ filter: /^provider$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__followUpIsolationFixture;
            export async function embedContent(_cred, _alias, inputs) {
              fixture().embedInputs.push([...inputs]);
              return inputs.map(() => new Array(512).fill(0.05));
            }
            export async function collectCompletion() { return ""; }
            export async function streamCompletion() { throw new Error("unused"); }
            export class ProviderError extends Error {}
          `,
          loader: "js",
        }));

        builder.onLoad({ filter: /^database$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__followUpIsolationFixture;
            export const database = () => ({
              from(table) {
                const eqs = {};
                const query = {
                  select() { return query; },
                  eq(col, val) { eqs[col] = val; return query; },
                  in(col, vals) { eqs[col] = vals; return query; },
                  abortSignal() { return query; },
                  async maybeSingle() {
                    if (table === "pages") {
                      fixture().exactPageCalls.push({
                        course: String(eqs.course ?? ""),
                        documentId: String(eqs.document_id ?? ""),
                        page: Number(eqs.page ?? 0),
                      });
                      const row = fixture().pages.find(
                        (p) =>
                          p.course === eqs.course &&
                          p.document_id === eqs.document_id &&
                          p.page === eqs.page,
                      );
                      return { data: row ?? null, error: null };
                    }
                    return { data: null, error: null };
                  },
                  then(resolve, reject) {
                    if (table === "courses") {
                      const ids = Array.isArray(eqs.id) ? eqs.id : eqs.id ? [eqs.id] : [];
                      const rows = fixture().courses
                        .filter((c) => !ids.length || ids.includes(c.id))
                        .map((c) => ({ id: c.id, manifest: c.manifest, revision: c.revision }));
                      return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
                    }
                    return Promise.resolve({ data: [], error: null }).then(resolve, reject);
                  },
                };
                return query;
              },
              rpc(name, args) {
                const query = {
                  abortSignal() { return query; },
                  then(resolve, reject) {
                    fixture().rpcCalls.push({ name, args: { ...args } });
                    const f = fixture();
                    if (f.forcedSearchRows) {
                      return Promise.resolve({ data: f.forcedSearchRows, error: null }).then(resolve, reject);
                    }
                    if (name === "search_course_pages") {
                      const docSet = Array.isArray(args.doc_ids) ? new Set(args.doc_ids) : null;
                      const keywords = String(args.keywords ?? "")
                        .toLowerCase()
                        .split(/[^a-z0-9/]+/)
                        .filter((t) => t && t !== "or");
                      const scoped = f.pages.filter(
                        (p) => p.course === args.course_id && (!docSet || docSet.has(p.document_id)),
                      );
                      const matched = scoped
                        .map((p) => {
                          const lower = p.body.toLowerCase();
                          const hits = keywords.filter((kw) => lower.includes(kw)).length;
                          return {
                            ...p,
                            hits,
                            semantic_similarity: p.semantic_similarity ?? null,
                          };
                        })
                        .filter((p) => p.hits > 0 || args.include_scoped_fallback)
                        .sort((a, b) => b.hits - a.hits || a.page - b.page)
                        .map((p, idx) => ({
                          ...p,
                          score: p.hits > 0 ? 1 / (60 + idx + 1) : 0,
                        }));
                      return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
                    }
                    if (name === "workspace_hybrid_search") {
                      const courseSet = new Set(args.course_ids ?? []);
                      const keywords = String(args.keywords ?? "")
                        .toLowerCase()
                        .split(/[^a-z0-9/]+/)
                        .filter((t) => t && t !== "or");
                      const matched = f.pages
                        .filter((p) => courseSet.has(p.course))
                        .map((p) => {
                          const lower = p.body.toLowerCase();
                          const hits = keywords.filter((kw) => lower.includes(kw)).length;
                          return {
                            ...p,
                            score: hits > 0 ? 0.015 * hits : 0,
                          };
                        })
                        .filter((p) => p.score > 0);
                      return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
                    }
                    return Promise.resolve({ data: [], error: null }).then(resolve, reject);
                  },
                };
                return query;
              },
            });
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const dir = await mkdtemp(join(tmpdir(), "followup-isolation-"));
try {
  const modPath = join(dir, "bundle.mjs");
  await writeFile(modPath, bundled.outputFiles[0].text, "utf8");
  const mod = (await import(modPath)) as {
    isTutorFollowUpPrompt: (prompt: string) => boolean;
    selectTutorFollowUpContext: (query: string, priorUserTurns: readonly string[]) => string | undefined;
    retrieveContext: (input: Record<string, unknown>) => Promise<{
      evidence: { id: string; label: string; href: string; text: string }[];
      semantic: boolean;
    }>;
    manifestDigest: (data: unknown) => Promise<string>;
    retrieveWorkspaceCourseEvidence: (
      scope: unknown,
      query: string,
      selected: ReadonlySet<string> | undefined,
      embedding: { alias: string; values: number[] } | undefined,
      signal: AbortSignal,
      tutorPrompt?: string,
      knownRevision?: string | null,
      options?: { followUpContext?: string; evidenceOnly?: boolean },
    ) => Promise<{ source: { documentId: string; page: number; label: string }; text: string; score: number }[]>;
    retrieveWorkspaceMultiCourseEvidence: (
      scopes: readonly unknown[],
      query: string,
      embedding: { alias: string; values: number[] } | undefined,
      signal: AbortSignal,
      tutorPrompt?: string,
      options?: { followUpContext?: string; evidenceOnly?: boolean },
    ) => Promise<Map<string, { source: { documentId: string; page: number; label: string }; text: string; score: number }[]>>;
  };

  const baseModel = {
    key: "test-model",
    alias: "test-model",
    label: "Test Model",
    context: 128000,
    media: [],
    status: "verified",
  };
  const baseEmbedding = {
    alias: "Qwen3 VL Embedding 8B",
    verified: true,
  };

  function resetCalls() {
    state.embedInputs = [];
    state.exactPageCalls = [];
    state.rpcCalls = [];
    state.forcedSearchRows = null;
  }

  const pkDocId = "pk-deck";
  const pkPages = [
    {
      documentId: pkDocId,
      page: 4,
      text: "Drug clearance is the volume of plasma cleared of drug per unit time. CL equals Dose divided by AUC.",
    },
    {
      documentId: pkDocId,
      page: 12,
      text: "Vancomycin trough concentrations are monitored prior to the fourth dose to minimize nephrotoxicity.",
    },
  ];
  const pkCourseData = {
    documents: [
      {
        id: pkDocId,
        title: "PK Lecture 1",
        file: "pk-deck.pdf",
        bytes: 4096,
        sha256: createHash("sha256").update(pkDocId).digest("hex"),
        pages: 20,
        group: "unit-1",
        kind: "slide",
        relativePath: "pk-deck.pdf",
      },
    ],
    pages: pkPages,
    objectives: [],
    finalScope: { teaching: { [pkDocId]: true } },
  };
  const pkManifest = await mod.manifestDigest(pkCourseData);
  state.courses.splice(0, state.courses.length, {
    id: "pharmacokinetics",
    title: "Pharmacokinetics",
    manifest: pkManifest,
    revision: "rev-1",
    data: pkCourseData,
  });
  state.pages = pkPages.map((p) => ({
    course: "pharmacokinetics",
    document_id: p.documentId,
    page: p.page,
    purpose: "teaching",
    body: p.text,
  }));

  // 1. Deterministic follow-up detector tests.
  {
    const prior = [
      "Explain gentamicin peak concentrations",
      "What are aminoglycoside toxicity signs?",
      "Explain vancomycin trough monitoring on slide 12",
    ];
    for (const standalone of [
      "What is clearance?",
      "drug clearance?",
      "What is Zyxwvutrex-9000 code?",
      "What is K+?",
      "Explain slide 12",
    ]) {
      assert.equal(
        mod.isTutorFollowUpPrompt(standalone),
        false,
        `Standalone prompt ${JSON.stringify(standalone)} must not be flagged as a follow-up`,
      );
      assert.equal(
        mod.selectTutorFollowUpContext(standalone, prior),
        undefined,
        `Standalone prompt ${JSON.stringify(standalone)} must not attach prior turns`,
      );
    }

    for (const followUp of [
      "why not B?",
      "explain that step again",
      "explain that equation",
      "why?",
      "how does it work?",
      "compare this with IV dosing",
      "give me an example",
    ]) {
      assert.equal(
        mod.isTutorFollowUpPrompt(followUp),
        true,
        `Follow-up prompt ${JSON.stringify(followUp)} must be detected`,
      );
      const selected = mod.selectTutorFollowUpContext(followUp, prior);
      assert.equal(
        selected,
        "Explain vancomycin trough monitoring on slide 12",
        `Follow-up prompt ${JSON.stringify(followUp)} must select the most recent substantive user turn`,
      );
    }

    // Chained follow-ups should skip an intermediate bare "why?" to recover the active topic.
    assert.equal(
      mod.selectTutorFollowUpContext("explain that step again", [
        "Explain vancomycin trough monitoring on slide 12",
        "why?",
      ]),
      "Explain vancomycin trough monitoring on slide 12",
    );

    // Bounded slice cap (<= 400 chars).
    const longPrior = "vancomycin clearance ".repeat(60);
    const bounded = mod.selectTutorFollowUpContext("why not B?", [longPrior]);
    assert.ok(bounded && bounded.length <= 400, "Follow-up context must be bounded to <= 400 chars");
  }

  // 2. Acceptance criterion 1: 30-character unanswerable prompt after a slide-12 prompt
  // resolves requestedPage = 0 and returns zero evidence in evidenceOnly mode.
  {
    resetCalls();
    const unanswerable = "What is Zyxwvutrex-9000 code?";
    assert.equal(unanswerable.length, 29);
    const followUpContext = mod.selectTutorFollowUpContext(unanswerable, [
      "Explain vancomycin trough monitoring on slide 12",
    ]);
    assert.equal(followUpContext, undefined);

    const res = await mod.retrieveContext({
      course: "pharmacokinetics",
      tutorPrompt: unanswerable,
      owner: "student-1",
      thread: "thread-1",
      query: unanswerable,
      followUpContext,
      history: [],
      attachments: [],
      preloadedAttachments: [],
      sourceIds: ["pharmacokinetics:pk-deck"],
      evidenceOnly: true,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });

    assert.equal(state.exactPageCalls.length, 0, "Unanswerable prompt must not hijack fetchExactPage for stale slide 12");
    assert.equal(state.rpcCalls.length, 1, "Single-source search must run search_course_pages");
    assert.equal(state.rpcCalls[0].args.requested_page, null, "requested_page must be null (requestedPage = 0)");
    assert.doesNotMatch(String(state.rpcCalls[0].args.keywords), /vancomycin|trough|slide/i);
    assert.deepEqual(state.embedInputs, [[unanswerable]], "Embedding input must contain only the current turn");
    assert.equal(res.evidence.length, 0, "Unanswerable prompt in evidenceOnly mode must return zero evidence");

    // Also verify low-similarity semantic distractors are rejected in evidenceOnly mode.
    resetCalls();
    state.forcedSearchRows = [
      {
        course: "pharmacokinetics",
        document_id: pkDocId,
        page: 12,
        purpose: "teaching",
        body: pkPages[1].text,
        score: 0.016,
        semantic_similarity: 0.25,
      },
    ];
    const lowSimRes = await mod.retrieveContext({
      course: "pharmacokinetics",
      tutorPrompt: unanswerable,
      owner: "student-1",
      thread: "thread-1",
      query: unanswerable,
      followUpContext: undefined,
      history: [],
      attachments: [],
      preloadedAttachments: [],
      sourceIds: ["pharmacokinetics:pk-deck"],
      evidenceOnly: true,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.equal(lowSimRes.evidence.length, 0, "Low semantic similarity distractor must be rejected in evidenceOnly mode");
  }

  // 3. Acceptance criterion 2: 18-character topic switch after 3 prior turns uses only
  // current-turn askTerms/ftsTerms, skips stale requestedPage, and ranks current-turn page first.
  {
    resetCalls();
    const topicSwitch = "What is clearance?";
    assert.equal(topicSwitch.length, 18);
    const followUpContext = mod.selectTutorFollowUpContext(topicSwitch, [
      "Explain gentamicin peak concentrations on slide 3",
      "What are aminoglycoside toxicity signs on slide 7?",
      "Explain vancomycin trough monitoring on slide 12",
    ]);
    assert.equal(followUpContext, undefined);

    const res = await mod.retrieveContext({
      course: "pharmacokinetics",
      tutorPrompt: topicSwitch,
      owner: "student-1",
      thread: "thread-2",
      query: topicSwitch,
      followUpContext,
      history: [],
      attachments: [],
      preloadedAttachments: [],
      sourceIds: ["pharmacokinetics:pk-deck"],
      evidenceOnly: true,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });

    assert.equal(state.exactPageCalls.length, 0, "Short topic switch must not hijack fetchExactPage");
    assert.equal(state.rpcCalls[0].args.requested_page, null, "Short topic switch must resolve requestedPage = 0");
    assert.equal(String(state.rpcCalls[0].args.keywords), '"clearance"', "FTS keywords must contain only current-turn term");
    assert.deepEqual(state.embedInputs, [[topicSwitch]], "Embedding must use only the current turn");
    assert.equal(res.evidence.length, 1, "Only the clearance slide should survive evidenceOnly filtering");
    assert.match(res.evidence[0].label, /p\. 4/, "Clearance slide (p. 4) must be returned");

    // When followUpContext IS present alongside a current-turn domain term, current-turn matches must outrank prior-turn matches.
    resetCalls();
    const comparative = "compare this with clearance";
    const ranked = await mod.retrieveContext({
      course: "pharmacokinetics",
      tutorPrompt: comparative,
      owner: "student-1",
      thread: "thread-2",
      query: comparative,
      followUpContext: "Explain vancomycin trough monitoring nephrotoxicity",
      history: [],
      attachments: [],
      preloadedAttachments: [],
      sourceIds: ["pharmacokinetics:pk-deck"],
      evidenceOnly: false,
      credential: "cred",
      embedding: undefined,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.ok(ranked.evidence.length >= 2, "Both current-turn and prior-turn slides should be retrieved when evidenceOnly is false");
    assert.match(ranked.evidence[0].label, /p\. 4/, "Current-turn clearance slide must rank ahead of prior-turn vancomycin slide");
  }

  // 4. Acceptance criterion 3: explicit page request in current turn on single selected source
  // still calls fetchExactPage for that page.
  {
    resetCalls();
    const explicitPage = "Explain slide 12";
    const res = await mod.retrieveContext({
      course: "pharmacokinetics",
      tutorPrompt: explicitPage,
      owner: "student-1",
      thread: "thread-3",
      query: explicitPage,
      followUpContext: undefined,
      history: [],
      attachments: [],
      preloadedAttachments: [],
      sourceIds: ["pharmacokinetics:pk-deck"],
      evidenceOnly: true,
      credential: "cred",
      embedding: undefined,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });

    assert.deepEqual(
      state.exactPageCalls,
      [{ course: "pharmacokinetics", documentId: pkDocId, page: 12 }],
      "Explicit current-turn page request on single source must call fetchExactPage",
    );
    assert.equal(state.rpcCalls.length, 0, "Single-source explicit page request should bypass search_course_pages");
    assert.equal(res.evidence.length, 1);
    assert.match(res.evidence[0].label, /p\. 12/);
  }

  // 5. Acceptance criterion 4: short referential follow-ups ("why not B?", "explain that equation")
  // still retrieve relevant passages from the prior topic without stale requestedPage hijacking.
  {
    for (const followUpPrompt of ["why not B?", "explain that equation"]) {
      resetCalls();
      const followUpContext = mod.selectTutorFollowUpContext(followUpPrompt, [
        "Explain vancomycin trough monitoring on slide 12",
      ]);
      assert.ok(followUpContext, `${followUpPrompt} must attach bounded follow-up context`);

      const res = await mod.retrieveContext({
        course: "pharmacokinetics",
        tutorPrompt: followUpPrompt,
        owner: "student-1",
        thread: "thread-4",
        query: followUpPrompt,
        followUpContext,
        history: [],
        attachments: [],
        preloadedAttachments: [],
        sourceIds: ["pharmacokinetics:pk-deck"],
        evidenceOnly: true,
        credential: "cred",
        embedding: baseEmbedding,
        model: baseModel,
        models: [baseModel],
        signal: new AbortController().signal,
        onStatus: () => {},
      });

      assert.equal(state.exactPageCalls.length, 0, `Follow-up ${followUpPrompt} must not parse slide 12 from prior turn`);
      assert.equal(state.rpcCalls[0].args.requested_page, null, `Follow-up ${followUpPrompt} must resolve requestedPage = 0`);
      assert.match(String(state.rpcCalls[0].args.keywords), /vancomycin/i, `Follow-up ${followUpPrompt} must include bounded prior-turn recall terms`);
      assert.equal(state.embedInputs.length, 1, "Follow-up must use at most 1 embedding call (zero extra subrequests)");
      assert.ok(
        res.evidence.some((item) => item.label.includes("p. 12")),
        `Follow-up ${followUpPrompt} must retrieve relevant vancomycin passage`,
      );
    }
  }

  // 6. Multi-course evidence requestedPage isolation.
  {
    resetCalls();
    const scope = { course: "pharmacokinetics", title: "Pharmacokinetics", data: pkCourseData };
    await mod.retrieveWorkspaceMultiCourseEvidence(
      [scope],
      "What is clearance?",
      undefined,
      new AbortController().signal,
      "What is clearance?",
      { followUpContext: "Explain vancomycin on slide 12", evidenceOnly: true },
    );
    assert.equal(state.rpcCalls.length, 1);
    assert.equal(state.rpcCalls[0].name, "workspace_hybrid_search");
    assert.equal(
      state.rpcCalls[0].args.requested_page,
      null,
      "Multi-course search must never parse requestedPage from followUpContext",
    );
  }

  console.log("Chat query/follow-up isolation checks passed.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
