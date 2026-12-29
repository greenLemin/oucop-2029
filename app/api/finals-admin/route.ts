import { backfillPublicHealthScores } from "@/lib/finals/attempts";
import { findCourse, findDocument } from "@/lib/finals/catalog";
import { config, errorResponse, FinalsError, json, requireOwner } from "@/lib/finals/db";
import { corpusStatus, embeddingProbe, importCorpus, indexEmbeddingBatch, retrieveEvidence } from "@/lib/finals/corpus";
import { probeBuilderProfile } from "@/lib/finals/custom-generator";
import {
  decideQuestionReport,
  inspectQuestionReport,
  listQuestionReports,
  probeQuestionReport,
  reportStatuses,
  retryQuestionReport,
  rollbackQuestionReport,
  type ListQuestionReportsOptions,
  type ReportStatus,
} from "@/lib/finals/question-reports";
import { generateTutorReply, recordCall } from "@/lib/finals/tutor-ai";
import { availableFiles, importPdf, verifyStoredPdf } from "@/lib/finals/files";
import { courseProbeQuestion } from "@/lib/finals/probe";
import { checkRuntimeSchemaParity } from "@/lib/schema-parity";

export const dynamic = "force-dynamic";

async function access(request: Request) {
  if (config.FINALS_MAINTENANCE !== "true") throw new FinalsError("Maintenance is closed.", 404);
  const user = await requireOwner(request);
  const search = new URL(request.url).searchParams;
  const course = findCourse(search.get("course") ?? "pharmacy-practice-iii");
  if (!course) throw new FinalsError("This course is unavailable.", 404);
  return { user, search, course };
}

function reportId(params: URLSearchParams) {
  const id = params.get("id");
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw new FinalsError("Invalid question report.");
  return id;
}

function parseTimestampParam(params: URLSearchParams, name: string, required: true): number;
function parseTimestampParam(params: URLSearchParams, name: string, required: false): number | undefined;
function parseTimestampParam(params: URLSearchParams, name: string, required: boolean): number | undefined {
  const raw = params.get(name)?.trim();
  if (!raw) {
    if (required) throw new FinalsError(`Missing ${name}.`, 400);
    return undefined;
  }
  if (!/^\d+$/.test(raw)) throw new FinalsError(`Invalid ${name}.`, 400);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new FinalsError(`Invalid ${name}.`, 400);
  }
  return parsed;
}

function parseReportListOptions(params: URLSearchParams): ListQuestionReportsOptions {
  const options: ListQuestionReportsOptions = {};
  const cursor = params.get("cursor")?.trim();
  if (cursor) options.cursor = cursor;

  const rawLimit = params.get("limit")?.trim();
  if (rawLimit) {
    if (!/^\d+$/.test(rawLimit)) throw new FinalsError("Invalid page size.", 400);
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
      throw new FinalsError("Invalid page size.", 400);
    }
    options.limit = parsedLimit;
  }

  const rawStatus = params.get("status")?.trim();
  if (rawStatus) {
    if (!reportStatuses.includes(rawStatus as ReportStatus)) {
      throw new FinalsError("Invalid report status filter.", 400);
    }
    options.status = rawStatus as ReportStatus;
  }

  const course = params.get("course")?.trim();
  if (course) options.course = course;

  return options;
}

export async function GET(request: Request) {
  try {
    const search = new URL(request.url).searchParams;
    if (search.get("view") === "question-reports" || search.get("view") === "question-report") {
      await requireOwner(request);
      return json(
        search.get("view") === "question-reports"
          ? await listQuestionReports(parseReportListOptions(search))
          : await inspectQuestionReport(reportId(search)),
      );
    }
    if (search.get("view") === "verify-files") {
      await requireOwner(request);
      const course = findCourse(search.get("course") ?? "");
      if (!course) throw new FinalsError("This course is unavailable.", 404);
      const id = search.get("file")?.trim();
      if (!id) throw new FinalsError("Specify a course file to verify.", 400);
      const document = findDocument(course.data, id);
      if (!document) throw new FinalsError("This course file is unavailable.", 404);
      return json({ files: [{ id: document.id, verified: await verifyStoredPdf(course.id, document) }] });
    }
    if (search.get("view") === "schema-parity") {
      await requireOwner(request);
      const report = await checkRuntimeSchemaParity({ signal: request.signal });
      return json(report, report.ok ? 200 : 503);
    }
    const { course } = await access(request);
    const files = await availableFiles(course.id, course.data.documents);
    return json({ files, corpus: await corpusStatus(course.id) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const action = params.get("action");
    if (action === "question-report-probe" || action === "retry-question-report" || action === "rollback-question-report" || action === "approve-question-report" || action === "reject-question-report") {
      const owner = await requireOwner(request);
      if (action === "question-report-probe") return json(await probeQuestionReport(owner.userId, request.signal));
      const id = reportId(params);
      if (action === "rollback-question-report") {
        return json(await rollbackQuestionReport(id));
      }
      const expectedUpdatedAt = parseTimestampParam(params, "expectedUpdatedAt", true);
      if (action === "retry-question-report") {
        return json(await retryQuestionReport(id, expectedUpdatedAt, request.signal));
      }
      if (action === "approve-question-report") {
        const proposalCreatedAt = parseTimestampParam(params, "proposalCreatedAt", true);
        return json(await decideQuestionReport(id, true, expectedUpdatedAt, proposalCreatedAt));
      }
      const proposalCreatedAt = parseTimestampParam(params, "proposalCreatedAt", false);
      return json(await decideQuestionReport(id, false, expectedUpdatedAt, proposalCreatedAt));
    }
    if (action === "builder-probe") {
      const owner = await requireOwner(request);
      const profile = params.get("profile");
      if (profile !== "primary" && profile !== "alternate")
        throw new FinalsError("Choose the primary or alternate builder profile.", 400);
      const cycle = Number.parseInt(params.get("cycle") ?? "1", 10);
      if (![1, 2, 3].includes(cycle)) throw new FinalsError("Choose a builder test cycle from one to three.", 400);
      return json(await probeBuilderProfile(owner.userId, profile,
        AbortSignal.any([request.signal, AbortSignal.timeout(160_000)]),
        request.headers.get("cf-connecting-ip") ?? undefined, cycle));
    }
    if (action === "regrade-php-q11") {
      await requireOwner(request);
      const cursor = params.get("cursor");
      if (cursor && !/^[0-9a-f-]{36}$/i.test(cursor)) throw new FinalsError("Invalid results cursor.");
      return json(await backfillPublicHealthScores(cursor ?? undefined));
    }
    const { search, course, user } = await access(request);
    if (search.get("action") === "probe") {
      if (course.customOnly) throw new FinalsError("Use the custom exam builder to check this course.", 404);
      const profile = search.get("profile");
      if (profile !== null && profile !== "primary" && profile !== "alternate") throw new FinalsError("Choose a configured model profile.");
      const question = courseProbeQuestion(course);
      const evidence = (await retrieveEvidence({ course: course.id, data: course.data, customOnly: course.customOnly }, question, undefined, { purpose: "teaching", signal: request.signal })).slice(0, 3);
      const reply = await generateTutorReply({ user: user.userId, courseTitle: course.title, mode: "ask", question, evidence, history: [], context: "",
        signal: request.signal, pool: "diagnostic", diagnosticProfile: profile ?? undefined,
        clientIp: request.headers.get("cf-connecting-ip") ?? undefined });
      if (reply.status !== "grounded" || !reply.sources?.length) throw new FinalsError("The model did not return a grounded answer with a verified citation.", 503);
      return json(reply);
    }
    if (search.get("action") === "import-corpus")
      return json(await importCorpus({ course: course.id, data: course.data, customOnly: course.customOnly }, request));
    if (search.get("action") === "probe-embedding") {
      await recordCall(user.userId, "diagnostic");
      return json(await embeddingProbe());
    }
    if (search.get("action") === "embed-corpus") return json(await indexEmbeddingBatch(course.id));
    const document = findDocument(course.data, search.get("file") ?? "");
    if (!document) throw new FinalsError("This course file is unavailable.", 404);
    await importPdf(course.id, document, request);
    return json({ id: document.id, available: true });
  } catch (error) {
    return errorResponse(error);
  }
}
