import { copyExam } from "@/lib/finals/exam-copy";
import { z } from "zod";
import { getApiAccount } from "@/app/account";
import { admitGuestQuestionReport, refundGuestQuestionReport, saveGuestReportItem } from "@/lib/finals/question-reports";
import { applyQuestionCorrections, originalRevision } from "@/lib/finals/question-grading";
import { findCourse, isInactiveCourseStub, publicQuestion, reviewQuestion } from "@/lib/finals/catalog";
import { GuestReportSourceError, guestReportSourceSchema, resolveGuestReportSource } from "@/lib/finals/guest-report-source";
import { admitGuestStepClaim } from "@/lib/finals/ai-admission";
import {
  applyUserPause,
  assertCalculationsSupported,
  assertShortenableDraft,
  buildSummaryCore,
  clientTabIdSchema,
  createInitialBuildState,
  customExamCapabilities,
  customSettingsSchema,
  customTitleSchema,
  derivedExamTitle,
  deriveGuestBuildStatus,
  isRetryBlocked,
  resetPausedBuildState,
} from "@/lib/finals/custom-exam-shared";
import { advanceGuestBuild, focusIssue, settingsIssue, validateSettings } from "@/lib/finals/custom-generator";
import type { BuildState } from "@/lib/finals/custom-store";
import { generationCorpusReady } from "@/lib/finals/corpus";
import { config, db, errorResponse, FinalsError, isFinalsError, json } from "@/lib/finals/db";
import { readBoundedJson } from "@/lib/finals/request-body";
import {
  guestExamArtifact, guestQuotaId, guestSession, requireGuestSameOrigin, signGuestBuild,
  signGuestExamArtifact, verifyGuestBuild, verifyGuestBuildWithToken, verifyGuestExamArtifact,
} from "@/lib/finals/guest-ai";
import { claimGuestStep, completeGuestStep, deleteGuestStepResults, releaseGuestStep } from "@/lib/finals/guest-step-store";
import type { GuestStepClaim } from "@/lib/finals/guest-step-store";
import { settleCleanup } from "@/lib/worker-context";
import { providerAvailable } from "@/lib/finals/tutor-ai";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ course: string }> };
const reportCategories = ["answer_key", "rationale", "wording", "citation"] as const;
const reportSource = guestReportSourceSchema;
const actions = z.discriminatedUnion("action", [
  z.object({action:z.literal("shorten"),continuation:z.string().min(1).max(1850000)}),
  z.object({action:z.literal("replace"),artifact:z.string().min(1).max(1400000),number:z.number().int().min(1).max(100)}),
  z.object({ action: z.literal("create"), id: z.uuid(), title: customTitleSchema, settings: customSettingsSchema }),
  z.object({ action: z.literal("advance"), continuation: z.string().min(1).max(1_850_000), stepId: z.uuid().optional(), clientTabId: clientTabIdSchema }),
  z.object({ action: z.literal("resume"), continuation: z.string().min(1).max(1_850_000), stepId: z.uuid().optional(), clientTabId: clientTabIdSchema }),
  z.object({ action: z.literal("pause"), continuation: z.string().min(1).max(1_850_000) }),
  z.object({ action: z.literal("delete"), continuation: z.string().min(1).max(1_850_000) }),
  z.object({ action: z.literal("report-question"), category: z.enum(reportCategories), note: z.string().trim().max(500).optional(), attemptId: z.uuid(),
    source: reportSource }),
]);

function withCookie(response: Response, value?: string) {
  if (!value) return response;
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function payloadResponse(body: string, setCookie?: string) {
  return withCookie(new Response(body, {
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  }), setCookie);
}

function summary(title: string, state: BuildState) {
  const status = deriveGuestBuildStatus(state);
  return {
    ...buildSummaryCore(title, state, status === "ready"),
    status,
  };
}

export async function GET(request: Request, context: Context) {
  try {
    requireGuestSameOrigin(request);
    if (await getApiAccount()) throw new FinalsError("Use the signed-in study APIs for this account.", 403);
    const { course } = await context.params;
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    if (isInactiveCourseStub(catalog.data)) throw new FinalsError("This course is unavailable.", 404);
    const capabilities = await customExamCapabilities(
      { course, customOnly: catalog.customOnly, data: catalog.data },
      () => generationCorpusReady({ course, data: catalog.data }),
    );
    const signingAvailable = Boolean(config.FINALS_GUEST_SIGNING_KEY?.trim());
    const available = providerAvailable() && signingAvailable;
    return json({ available, generationReady: available, ...capabilities });
  } catch (error) { return errorResponse(error); }
}

export async function POST(request: Request, context: Context) {
  let session: Awaited<ReturnType<typeof guestSession>> | undefined;
  let step: Extract<GuestStepClaim, { kind: "claimed" }> | undefined;
  let stepBuildId = "";
  let stepId = "";
  let stepCommitted = false;
  try {
    requireGuestSameOrigin(request);
    if (await getApiAccount()) throw new FinalsError("Use the signed-in study APIs for this account.", 403);
    session = await guestSession(request);
    const { course } = await context.params;
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    if (isInactiveCourseStub(catalog.data)) throw new FinalsError("This course is unavailable.", 404);
    const parsed = actions.safeParse(await readBoundedJson(request, {
      maxBytes: 2_000_000,
      tooLargeMessage: "This guest continuation is too large.",
    }));
    if (!parsed.success) throw new FinalsError("This guest study action is invalid.", 400);
    const action = parsed.data;
    const scope = {
      user: guestQuotaId(session), course, courseTitle: catalog.title, data: catalog.data,
      customOnly: catalog.customOnly, anonymous: true as const,
      clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
    };

    if (action.action === "report-question") {
      let question;
      let identity;
      try {
        ({ question, identity } = await resolveGuestReportSource({
          course,
          data: catalog.data,
          source: action.source,
          verifyArtifact: verifyGuestExamArtifact,
        }));
      } catch (error) {
        if (error instanceof GuestReportSourceError) throw new FinalsError(error.message, error.status);
        throw error;
      }
      const effective=await applyQuestionCorrections(scope,[question]);
      const item=effective.questions[0];
      const revision=effective.revisions[item.id]??originalRevision(course,item.id);
      const findSaved = () => db().prepare(`SELECT id,status,detail FROM finals_question_reports
        WHERE course=? AND subject=? AND question_id=? AND based_on=?`)
        .bind(course, identity, question.id, revision).first<{ id: string; status: string; detail: string | null }>();
      const existing = await findSaved();
      if (existing) return withCookie(json(existing), session.setCookie);
      const reporterId = guestQuotaId(session);
      const recent = await db().prepare(`SELECT COUNT(*) AS total FROM finals_question_reports
        WHERE reporter_id=? AND created_at>?`).bind(reporterId, Date.now() - 24 * 60 * 60 * 1000).first<{ total: number }>();
      if ((recent?.total ?? 0) >= 20) throw new FinalsError("Too many question reports were submitted from this browser. Try again tomorrow.", 429);
      let admissionId: string;
      try {
        admissionId = await admitGuestQuestionReport({ clientIp: scope.clientIp });
      } catch (error) {
        if (isFinalsError(error) && error.status === 429) {
          const raced = await findSaved();
          if (raced) return withCookie(json(raced), session.setCookie);
        }
        throw error;
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      const note = action.note?.trim() || null;
      let inserted: { id: string; status: string; detail: string | null } | null;
      try {
        inserted = await db().prepare(`INSERT INTO finals_question_reports
          (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,note,status,lease,lease_until,detail,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id,status,detail`)
          .bind(id, course, identity, question.id, reporterId, action.attemptId, revision, action.category, note,
            "needs_owner", null, 0, "Guest report · " + question.stem.slice(0, 500), now, now)
          .first<{ id: string; status: string; detail: string | null }>();
      } catch (error) {
        await refundGuestQuestionReport(admissionId);
        throw error;
      }
      if (!inserted) {
        await refundGuestQuestionReport(admissionId);
        const saved = await findSaved();
        return withCookie(json(saved ?? { id, status: "needs_owner", detail: "Report submitted for owner review." }), session.setCookie);
      }
      await saveGuestReportItem(id,{question:publicQuestion(item),feedback:reviewQuestion(item,{questionIds:[item.id],answers:{},checked:[],flags:[],cursor:0})});
      return withCookie(json(inserted), session.setCookie);
    }

    if (action.action === "shorten") {
      const original = await verifyGuestBuild(action.continuation, course, session);
      assertShortenableDraft(original.state);
      const state = copyExam(original.state.settings, original.state.questions);
      await deleteGuestStepResults(session.id, original.id);
      return withCookie(json({
        id: original.id,
        build: summary(original.title, state),
        artifact: await signGuestExamArtifact(guestExamArtifact(original.id, course, original.title, state)),
      }), session.setCookie);
    }
    if (action.action === "replace") {
      if (!providerAvailable()) throw new FinalsError("AI exam generation is unavailable.", 503);
      const id = crypto.randomUUID();
      const original = await verifyGuestExamArtifact(action.artifact, course);
      const state = copyExam(original.settings, original.questions, action.number);
      validateSettings(scope, state.settings);
      const title = derivedExamTitle(original.title, "replace");
      return withCookie(json({ id, build: summary(title, state), continuation: await signGuestBuild({ id, course, state, title, session: session.id, expiresAt: session.expiresAt, version: 1 }) }, 201), session.setCookie);
    }
    if (action.action === "create") {
      if (!providerAvailable()) throw new FinalsError("AI exam generation is unavailable.", 503);
      assertCalculationsSupported(catalog.customOnly, action.settings);
      validateSettings(scope, action.settings);
      const state = createInitialBuildState(action.settings, settingsIssue(scope, action.settings));
      const build = { version: 1 as const, id: action.id, course, session: session.id, expiresAt: session.expiresAt, title: action.title, state };
      return withCookie(json({ continuation: await signGuestBuild(build), build: summary(action.title, state) }, 201), session.setCookie);
    }

    const { build, canonicalToken } = await verifyGuestBuildWithToken(action.continuation, course, session);
    // Renew only after the signed draft and same-browser session have both been verified.
    build.expiresAt = session.expiresAt;
    if (action.action === "resume") {
      if (isRetryBlocked(build.state.pause))
        throw new FinalsError("This build can be resumed when its retry time arrives.", 429);
      build.state = resetPausedBuildState(build.state);
      return withCookie(json({
        continuation: await signGuestBuild(build), build: summary(build.title, build.state),
      }), session.setCookie);
    }
    if (action.action === "pause") {
      build.state = applyUserPause(build.state);
      return withCookie(json({
        continuation: await signGuestBuild(build), build: summary(build.title, build.state),
      }), session.setCookie);
    }
    if (action.action === "delete") {
      await deleteGuestStepResults(session.id, build.id);
      return withCookie(json({ deleted: true }), session.setCookie);
    }
    if (!build.state.pause && !build.state.issue && build.state.questions.length === build.state.settings.total) {
      const buildSummary = summary(build.title, build.state);
      const artifact = guestExamArtifact(build.id, course, build.title, build.state);
      return withCookie(
        json({ build: buildSummary, artifact: await signGuestExamArtifact(artifact) }),
        session.setCookie,
      );
    }
    if (build.state.pause || build.state.issue) {
      return withCookie(
        json({ continuation: await signGuestBuild(build), build: summary(build.title, build.state) }),
        session.setCookie,
      );
    }
    const savedFocusIssue = focusIssue(scope, build.state.settings);
    if (savedFocusIssue) {
      const state: BuildState = {
        ...build.state,
        issue: savedFocusIssue,
        pause: { kind: "focus-changed" },
      };
      return withCookie(
        json({ continuation: await signGuestBuild({ ...build, state }), build: summary(build.title, state) }),
        session.setCookie,
      );
    }

    if (!providerAvailable()) throw new FinalsError("AI exam generation is unavailable.", 503);
    await admitGuestStepClaim({ clientIp: scope.clientIp });

    if (action.stepId) {
      const claim = await claimGuestStep({
        sessionId: session.id, buildId: build.id, stepId: action.stepId,
        operation: action.action, continuation: canonicalToken,
        clientTabId: action.clientTabId,
      });
      if (claim.kind === "cached") return payloadResponse(claim.body, session.setCookie);
      if (claim.kind === "running") {
        const response = json({ pending: true, retryAfterMs: claim.retryAfterMs, leaseOwner: claim.leaseOwner }, 202);
        response.headers.set("Retry-After", String(Math.max(1, Math.ceil(claim.retryAfterMs / 1000))));
        return withCookie(response, session.setCookie);
      }
      if (claim.kind === "conflict")
        throw new FinalsError("This draft advanced in another tab. Reload to continue.", 409);
      step = claim;
      stepBuildId = build.id;
      stepId = action.stepId;
    }
    const finishStep = async (payload: object) => {
      const body = JSON.stringify(payload);
      if (step) {
        stepCommitted = await completeGuestStep({
          sessionId: session!.id, buildId: stepBuildId, stepId,
          leaseToken: step.leaseToken, resultKey: step.resultKey, body,
        });
        if (!stepCommitted) {
          const response = json({ pending: true, retryAfterMs: 750, leaseOwner: "other" }, 202);
          response.headers.set("Retry-After", "1");
          return withCookie(response, session!.setCookie);
        }
      }
      return payloadResponse(body, session!.setCookie);
    };

    const { state, canceled } = await advanceGuestBuild(
      scope,
      build.state,
      AbortSignal.any([request.signal, AbortSignal.timeout(95_000)]),
    );
    if (canceled) {
      if (step) {
        const sessionId = session.id;
        const leaseToken = step.leaseToken;
        await settleCleanup(() =>
          releaseGuestStep({
            sessionId, buildId: stepBuildId, stepId, leaseToken,
          }),
        );
        step = undefined;
      }
      return withCookie(
        json(
          {
            error: request.signal.aborted
              ? "The build step was canceled before completing."
              : "The build step timed out before completing. Retry to continue.",
            canceled: true,
          },
          request.signal.aborted ? 499 : 408,
        ),
        session.setCookie,
      );
    }
    const buildSummary = summary(build.title, state);
    if (buildSummary.status === "ready") {
      const artifact = guestExamArtifact(build.id, course, build.title, state);
      return await finishStep({ build: buildSummary, artifact: await signGuestExamArtifact(artifact) });
    }
    const continuation = await signGuestBuild({ ...build, state });
    return await finishStep({ continuation, build: buildSummary });
  } catch (error) {
    if (step && !stepCommitted && session) {
      const sessionId = session.id;
      const leaseToken = step.leaseToken;
      await settleCleanup(() =>
        releaseGuestStep({
          sessionId, buildId: stepBuildId, stepId, leaseToken,
        }),
      );
    }
    return withCookie(errorResponse(error), session?.setCookie);
  }
}
