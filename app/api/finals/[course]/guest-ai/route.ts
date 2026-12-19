import { CLIENT_TAB_ID_PATTERN } from "@/lib/finals/build-progress";
import { copyExam } from "@/lib/finals/exam-copy";
import { z } from "zod";
import { getAccount } from "@/app/account";
import {
  admitGuestQuestionReport,
  refundGuestQuestionReport,
  saveGuestReportItem,
} from "@/lib/finals/question-reports";
import {
  applyQuestionCorrections,
  originalRevision,
} from "@/lib/finals/question-grading";
import {
  findCourse,
  isInactiveCourseStub,
  loadCourseExam,
  loadDrillPool,
  publicQuestion,
  reviewQuestion,
} from "@/lib/finals/catalog";
import { calculationObjectives } from "@/lib/finals/custom-capabilities";
import {
  advanceGuestBuild,
  settingsIssue,
  validateSettings,
} from "@/lib/finals/custom-generator";
import type { BuildState } from "@/lib/finals/custom-store";
import { providerAttemptLimit } from "@/lib/finals/custom-types";
import type { CustomSettings } from "@/lib/finals/custom-types";
import { generationCorpusReady } from "@/lib/finals/corpus";
import {
  config,
  db,
  errorResponse,
  FinalsError,
  isFinalsError,
  json,
} from "@/lib/finals/db";
import {
  guestExamArtifact,
  guestQuotaId,
  guestSession,
  requireGuestSameOrigin,
  signGuestBuild,
  signGuestExamArtifact,
  verifyGuestBuild,
  verifyGuestExamArtifact,
} from "@/lib/finals/guest-ai";
import {
  claimGuestStep,
  completeGuestStep,
  deleteGuestStepResults,
  releaseGuestStep,
} from "@/lib/finals/guest-step-store";
import type { GuestStepClaim } from "@/lib/finals/guest-step-store";
import { guestTutorTurn } from "@/lib/finals/tutor";
import { providerAvailable } from "@/lib/finals/tutor-ai";
import { tutorModes } from "@/lib/finals/types";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ course: string }> };
const titleSchema = z.string().trim().min(1).max(80);
const ids = z.array(z.string().trim().min(1).max(115)).min(1).max(90);
const reportCategories = [
  "answer_key",
  "rationale",
  "wording",
  "citation",
] as const;
const reportSource = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("premade"),
      version: z.string().regex(/^V[1-9][0-9]?$/),
      qid: z.string().min(1).max(100),
    })
    .strict(),
  z
    .object({ kind: z.literal("drill"), qid: z.string().min(1).max(100) })
    .strict(),
  z
    .object({
      kind: z.literal("ai"),
      artifact: z.string().min(1).max(1_400_000),
      artifactId: z.string().uuid(),
      qid: z.string().min(1).max(100),
    })
    .strict(),
]);
const settings = z.object({
  difficulty: z
    .enum(["foundational", "applied", "challenging", "mixed"])
    .default("mixed"),
  documentIds: z.array(z.string().min(1).max(150)).max(60).optional(),
  preset: z.string().max(50).optional(),
  grounded: z.literal(true).default(true),
  total: z.number().int().min(1).max(100),
  multipleChoice: z.number().int().min(0).max(100),
  calculations: z.number().int().min(0).max(100),
  mode: z.enum(["exam", "study"]),
  minutes: z.number().int().min(1).max(240).optional(),
  focus: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("all") }),
    z.object({ kind: z.literal("lectures"), ids }),
    z.object({ kind: z.literal("objectives"), ids }),
  ]),
}) satisfies z.ZodType<CustomSettings>;
const tutorHistory = z
  .array(
    z
      .object({
        role: z.enum(["student", "tutor"]),
        mode: z.enum([
          "ask",
          "hint",
          "summary",
          "flashcards",
          "case",
          "quiz",
          "plan",
          "explain",
        ]),
        text: z.string().max(2200),
        topic: z.string().trim().min(1).max(115).optional(),
      })
      .strict(),
  )
  .max(12);
const guestAnswer = z.union([
  z.enum(["A", "B", "C", "D", "E"]),
  z.record(z.string().min(1).max(40), z.string().max(140)),
]);
const guestExplanation = z
  .object({
    qid: z.string().min(1).max(100),
    mode: z.enum(["exam", "study"]),
    submitted: z.boolean(),
    checked: z.boolean(),
    answer: guestAnswer.nullable(),
    version: z
      .string()
      .regex(/^V[1-9][0-9]?$/)
      .optional(),
    drill: z.literal(true).optional(),
    artifact: z.string().min(1).max(1_400_000).optional(),
    artifactId: z.string().uuid().optional(),
  })
  .strict()
  .refine(
    (value) =>
      [
        Boolean(value.version),
        Boolean(value.drill),
        Boolean(value.artifact && value.artifactId),
      ].filter(Boolean).length === 1,
  );
const objectiveResults = z
  .array(
    z
      .object({
        id: z.string().min(1).max(115),
        correct: z.number().int().nonnegative().max(1000),
        total: z.number().int().positive().max(1000),
      })
      .strict(),
  )
  .max(90);
const clientTabId = z.string().trim().regex(CLIENT_TAB_ID_PATTERN).optional();
const actions = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("shorten"),
    continuation: z.string().min(1).max(1850000),
  }),
  z.object({
    action: z.literal("replace"),
    artifact: z.string().min(1).max(1400000),
    number: z.number().int().min(1).max(100),
  }),
  z.object({
    action: z.literal("create"),
    id: z.string().uuid(),
    title: titleSchema,
    settings,
  }),
  z.object({
    action: z.literal("advance"),
    continuation: z.string().min(1).max(1_850_000),
    stepId: z.string().uuid().optional(),
    clientTabId,
  }),
  z.object({
    action: z.literal("resume"),
    continuation: z.string().min(1).max(1_850_000),
    stepId: z.string().uuid().optional(),
    clientTabId,
  }),
  z.object({
    action: z.literal("pause"),
    continuation: z.string().min(1).max(1_850_000),
  }),
  z.object({
    action: z.literal("delete"),
    continuation: z.string().min(1).max(1_850_000),
  }),
  z.object({
    action: z.literal("report-question"),
    category: z.enum(reportCategories),
    attemptId: z.string().uuid(),
    source: reportSource,
  }),
  z.object({
    action: z.literal("tutor"),
    mode: z.enum(tutorModes),
    text: z.string().trim().max(1100),
    topic: z.string().trim().min(1).max(115).optional(),
    history: tutorHistory.optional(),
    explanation: guestExplanation.optional(),
    objectiveResults: objectiveResults.optional(),
  }),
]);

async function readJson(request: Request) {
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json") ||
    !request.body
  )
    throw new FinalsError("This action needs a JSON request.", 415);
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2_000_000) {
        await reader.cancel();
        throw new FinalsError("This guest continuation is too large.", 413);
      }
      body += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(body + decoder.decode()) as unknown;
    } catch {
      throw new FinalsError("This request is invalid.", 400);
    }
  } finally {
    reader.releaseLock();
  }
}

function withCookie(response: Response, value?: string) {
  if (!value) return response;
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function payloadResponse(body: string, setCookie?: string) {
  return withCookie(
    new Response(body, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "private, no-store",
      },
    }),
    setCookie,
  );
}

function summary(title: string, state: BuildState) {
  const calculationsReady = state.questions.filter(
    (question) => question.fields?.length,
  ).length;
  const failed = state.providerFailure;
  return {
    stage:
      state.questions.length === state.settings.total
        ? "ready"
        : state.pending
          ? "verifying"
          : "drafting",
    title,
    status:
      state.questions.length === state.settings.total
        ? "ready"
        : state.pause || state.issue
          ? "paused"
          : "building",
    settings: state.settings,
    readyCount: state.questions.length,
    calculationsReady,
    multipleChoiceReady: state.questions.length - calculationsReady,
    issue: state.issue,
    pause: state.pause,
    ...(failed
      ? {
          providerProgress: {
            kind: failed.kind,
            stage: failed.stage ?? "builder",
            attempts: failed.attempts,
            limit: providerAttemptLimit,
            lastKind: failed.lastKind,
            ...(failed.serviceCode === "output_limit"
              ? { serviceCode: "output_limit" }
              : {}),
          },
        }
      : {}),
  };
}

export async function GET(request: Request, context: Context) {
  try {
    requireGuestSameOrigin(request);
    if (await getAccount())
      throw new FinalsError(
        "Use the signed-in study APIs for this account.",
        403,
      );
    const { course } = await context.params;
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    if (isInactiveCourseStub(catalog.data))
      throw new FinalsError("This course is unavailable.", 404);
    const corpusReady =
      (!catalog.customOnly && !catalog.data.finalScope) ||
      (await generationCorpusReady({ course, data: catalog.data }).catch(
        () => false,
      ));
    const signingAvailable = Boolean(
      config.FINALS_GUEST_SIGNING_KEY?.trim() ||
      config.OU_LITELLM_API_KEY?.trim(),
    );
    const available = providerAvailable() && signingAvailable;
    return json({
      available,
      generationReady: available,
      corpusReady,
      generationMode: corpusReady ? "grounded" : "hybrid",
      calculationObjectives: calculationObjectives(course),
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request, context: Context) {
  let session: Awaited<ReturnType<typeof guestSession>> | undefined;
  let step: Extract<GuestStepClaim, { kind: "claimed" }> | undefined;
  let stepBuildId = "";
  let stepId = "";
  let stepCommitted = false;
  try {
    requireGuestSameOrigin(request);
    if (await getAccount())
      throw new FinalsError(
        "Use the signed-in study APIs for this account.",
        403,
      );
    session = await guestSession(request);
    const { course } = await context.params;
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    if (isInactiveCourseStub(catalog.data))
      throw new FinalsError("This course is unavailable.", 404);
    const parsed = actions.safeParse(await readJson(request));
    if (!parsed.success)
      throw new FinalsError("This guest study action is invalid.", 400);
    const action = parsed.data;
    const scope = {
      user: guestQuotaId(session),
      course,
      courseTitle: catalog.title,
      data: catalog.data,
      customOnly: catalog.customOnly,
      anonymous: true as const,
      clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
    };

    if (action.action === "tutor") {
      const reply = await guestTutorTurn(
        scope,
        action,
        AbortSignal.any([request.signal, AbortSignal.timeout(38_000)]),
      );
      return withCookie(json({ reply }), session.setCookie);
    }

    if (action.action === "report-question") {
      let question;
      let identity = "";
      if (action.source.kind === "premade") {
        question = (
          await loadCourseExam(course, action.source.version, catalog.data)
        )?.find(({ id }) => id === action.source.qid);
      } else if (action.source.kind === "drill") {
        question = (await loadDrillPool(course, catalog.data)).find(
          ({ id }) => id === action.source.qid,
        );
      } else {
        const verifiedArtifact = await verifyGuestExamArtifact(
          action.source.artifact,
          course,
        );
        if (verifiedArtifact.id !== action.source.artifactId)
          throw new FinalsError(
            "This generated exam does not match the selected attempt.",
            422,
          );
        identity = "ai:" + verifiedArtifact.id;
        question = verifiedArtifact.questions.find(
          ({ id }) => id === action.source.qid,
        );
      }
      if (!question)
        throw new FinalsError(
          "This question is not available in the current course.",
          404,
        );
      const effective = await applyQuestionCorrections(scope, [question]);
      const item = effective.questions[0];
      const revision =
        effective.revisions[item.id] ?? originalRevision(course, item.id);
      const findSaved = () =>
        db()
          .prepare(
            `SELECT id,status,detail FROM finals_question_reports
        WHERE course=? AND subject=? AND question_id=? AND based_on=?`,
          )
          .bind(course, identity, question.id, revision)
          .first<{ id: string; status: string; detail: string | null }>();
      const existing = await findSaved();
      if (existing) return withCookie(json(existing), session.setCookie);
      const reporterId = guestQuotaId(session);
      const recent = await db()
        .prepare(
          `SELECT COUNT(*) AS total FROM finals_question_reports
        WHERE reporter_id=? AND created_at>?`,
        )
        .bind(reporterId, Date.now() - 24 * 60 * 60 * 1000)
        .first<{ total: number }>();
      if ((recent?.total ?? 0) >= 20)
        throw new FinalsError(
          "Too many question reports were submitted from this browser. Try again tomorrow.",
          429,
        );
      let admissionId: string;
      try {
        admissionId = await admitGuestQuestionReport({
          clientIp: scope.clientIp,
        });
      } catch (error) {
        if (isFinalsError(error) && error.status === 429) {
          const raced = await findSaved();
          if (raced) return withCookie(json(raced), session.setCookie);
        }
        throw error;
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      let inserted: {
        id: string;
        status: string;
        detail: string | null;
      } | null;
      try {
        inserted = await db()
          .prepare(
            `INSERT INTO finals_question_reports
          (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,lease,lease_until,detail,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id,status,detail`,
          )
          .bind(
            id,
            course,
            identity,
            question.id,
            reporterId,
            action.attemptId,
            revision,
            action.category,
            "needs_owner",
            null,
            0,
            "Guest report · " + question.stem.slice(0, 500),
            now,
            now,
          )
          .first<{ id: string; status: string; detail: string | null }>();
      } catch (error) {
        await refundGuestQuestionReport(admissionId);
        throw error;
      }
      if (!inserted) {
        await refundGuestQuestionReport(admissionId);
        const saved = await findSaved();
        return withCookie(
          json(
            saved ?? {
              id,
              status: "needs_owner",
              detail: "Report submitted for owner review.",
            },
          ),
          session.setCookie,
        );
      }
      await saveGuestReportItem(id, {
        question: publicQuestion(item),
        feedback: reviewQuestion(item, {
          questionIds: [item.id],
          answers: {},
          checked: [],
          flags: [],
          cursor: 0,
        }),
      });
      return withCookie(json(inserted), session.setCookie);
    }

    if (action.action === "shorten" || action.action === "replace") {
      const id = crypto.randomUUID();
      if (action.action === "shorten") {
        const original = await verifyGuestBuild(
          action.continuation,
          course,
          session,
        );
        if (
          original.state.pause?.kind !== "evidence" ||
          !original.state.questions.length
        )
          throw new FinalsError(
            "Only a source-limited draft with generated questions can be kept as a partial exam.",
            409,
          );
        const state = copyExam(
          original.state.settings,
          original.state.questions,
        );
        const title = original.title.slice(0, 65) + " · verified partial";
        return withCookie(
          json(
            {
              id,
              build: summary(title, state),
              artifact: await signGuestExamArtifact(
                guestExamArtifact(id, course, title, state),
              ),
            },
            201,
          ),
          session.setCookie,
        );
      }
      if (!providerAvailable())
        throw new FinalsError("AI exam generation is unavailable.", 503);
      const original = await verifyGuestExamArtifact(action.artifact, course);
      const state = copyExam(
        original.settings,
        original.questions,
        action.number,
      );
      validateSettings(scope, state.settings);
      const title = original.title.slice(0, 65) + " · revised";
      return withCookie(
        json(
          {
            id,
            build: summary(title, state),
            continuation: await signGuestBuild({
              id,
              course,
              state,
              title,
              session: session.id,
              expiresAt: session.expiresAt,
              version: 1,
            }),
          },
          201,
        ),
        session.setCookie,
      );
    }
    if (action.action === "create") {
      if (!providerAvailable())
        throw new FinalsError("AI exam generation is unavailable.", 503);
      if (catalog.customOnly && action.settings.calculations)
        throw new FinalsError("This course supports multiple-choice exams.");
      validateSettings(scope, action.settings);
      const state: BuildState = {
        settings: action.settings,
        questions: [],
        stalls: 0,
        issue: settingsIssue(scope, action.settings),
      };
      const build = {
        version: 1 as const,
        id: action.id,
        course,
        session: session.id,
        expiresAt: session.expiresAt,
        title: action.title,
        state,
      };
      return withCookie(
        json(
          {
            continuation: await signGuestBuild(build),
            build: summary(action.title, state),
          },
          201,
        ),
        session.setCookie,
      );
    }

    const build = await verifyGuestBuild(action.continuation, course, session);
    // Renew only after the signed draft and same-browser session have both been verified.
    build.expiresAt = session.expiresAt;
    if (
      (action.action === "advance" || action.action === "resume") &&
      action.stepId
    ) {
      const claim = await claimGuestStep({
        sessionId: session.id,
        buildId: build.id,
        stepId: action.stepId,
        operation: action.action,
        continuation: action.continuation,
        clientTabId: action.clientTabId,
      });
      if (claim.kind === "cached")
        return payloadResponse(claim.body, session.setCookie);
      if (claim.kind === "running") {
        const response = json(
          {
            pending: true,
            retryAfterMs: claim.retryAfterMs,
            leaseOwner: claim.leaseOwner,
          },
          202,
        );
        response.headers.set(
          "Retry-After",
          String(Math.max(1, Math.ceil(claim.retryAfterMs / 1000))),
        );
        return withCookie(response, session.setCookie);
      }
      if (claim.kind === "conflict")
        throw new FinalsError(
          "This draft advanced in another tab. Reload to continue.",
          409,
        );
      step = claim;
      stepBuildId = build.id;
      stepId = action.stepId;
    }
    const finishStep = async (payload: object) => {
      const body = JSON.stringify(payload);
      if (step) {
        stepCommitted = await completeGuestStep({
          sessionId: session!.id,
          buildId: stepBuildId,
          stepId,
          leaseToken: step.leaseToken,
          resultKey: step.resultKey,
          body,
        });
        if (!stepCommitted) {
          const response = json(
            { pending: true, retryAfterMs: 750, leaseOwner: "other" },
            202,
          );
          response.headers.set("Retry-After", "1");
          return withCookie(response, session!.setCookie);
        }
      }
      return payloadResponse(body, session!.setCookie);
    };
    if (action.action === "resume") {
      if (
        build.state.pause &&
        "retryAt" in build.state.pause &&
        build.state.pause.kind !== "daily-limit" &&
        build.state.pause.retryAt &&
        build.state.pause.retryAt > Date.now()
      )
        throw new FinalsError(
          "This build can be resumed when its retry time arrives.",
          429,
        );
      if (build.state.pause?.kind === "evidence") {
        build.state.stalls = 0;
        delete build.state.objectiveFailures;
        delete build.state.objectiveCooldowns;
        delete build.state.unavailableProposalObjectives;
        delete build.state.failedProposalObjective;
      }
      if (
        build.state.pause?.kind === "provider-output" ||
        build.state.pause?.kind === "provider-access" ||
        build.state.pause?.kind === "provider-timeout"
      ) {
        if (build.state.providerFailure)
          build.state.providerFailure.attempts = 0;
      }
      build.state.issue = null;
      delete build.state.pause;
      return await finishStep({
        continuation: await signGuestBuild(build),
        build: summary(build.title, build.state),
      });
    }
    if (action.action === "pause") {
      build.state.pause = { kind: "user" };
      build.state.issue = null;
      return withCookie(
        json({
          continuation: await signGuestBuild(build),
          build: summary(build.title, build.state),
        }),
        session.setCookie,
      );
    }
    if (action.action === "delete") {
      await deleteGuestStepResults(session.id, build.id);
      return withCookie(json({ deleted: true }), session.setCookie);
    }
    if (!providerAvailable())
      throw new FinalsError("AI exam generation is unavailable.", 503);

    const state = await advanceGuestBuild(
      scope,
      build.state,
      AbortSignal.any([request.signal, AbortSignal.timeout(95_000)]),
    );
    const buildSummary = summary(build.title, state);
    if (buildSummary.status === "ready") {
      const artifact = guestExamArtifact(build.id, course, build.title, state);
      return await finishStep({
        build: buildSummary,
        artifact: await signGuestExamArtifact(artifact),
      });
    }
    const continuation = await signGuestBuild({ ...build, state });
    return await finishStep({ continuation, build: buildSummary });
  } catch (error) {
    if (step && !stepCommitted && session)
      await releaseGuestStep({
        sessionId: session.id,
        buildId: stepBuildId,
        stepId,
        leaseToken: step.leaseToken,
      }).catch(() => undefined);
    return withCookie(errorResponse(error), session?.setCookie);
  }
}
