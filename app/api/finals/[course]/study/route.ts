import {z} from "zod";
import {getAccount} from "@/app/account";
import {findCourse} from "@/lib/finals/catalog";
import {db, json, FinalsError, errorResponse, requireApiUser} from "@/lib/finals/db";
import {GENERAL_STUDY_COURSE, safeStudyLink} from "@/lib/finals/study-items";
export const dynamic="force-dynamic";
type Context={params:Promise<{course:string}>};
const validCourse=(course:string)=>course===GENERAL_STUDY_COURSE||Boolean(findCourse(course));
const link=z.string().max(1900).refine(safeStudyLink);
const stamp=z.number().int().nonnegative().safe();
const item=z.object({
  id:z.string().min(1).max(260),kind:z.enum(["card","guide","quiz","note","plan"]),
  title:z.string().max(4000),body:z.string().max(65000),href:link.optional(),
  sources:z.array(z.object({label:z.string().max(800),href:link})).max(25).optional(),
  objectiveIds:z.array(z.string().max(120)).max(100).optional(),dueAt:stamp.optional(),streak:stamp.optional(),
  ease:z.number().min(1.3).max(4).optional(),intervalDays:z.number().min(0).max(3650).optional(),
  lapses:z.number().int().nonnegative().max(10000).optional(),stepIndex:z.number().int().nonnegative().max(10).optional(),
  suspended:z.boolean().optional(),category:z.string().max(100).optional(),confidence:z.number().min(1).max(5).optional(),
  completed:z.array(z.string().max(200)).max(50).optional(),examDate:z.string().max(10).optional(),
  minutes:z.number().int().min(1).max(240).optional(),dailyReviewCap:z.number().int().min(1).max(100).optional(),
  updatedAt:stamp,deleted:z.boolean().optional(),
});
export async function GET(request:Request,{params}:Context) {
  try {
    const {course}=await params;
    if(!validCourse(course))throw new FinalsError("Unknown course.",404);
    const user=await getAccount();
    if(!user)return json({account:null,items:[]});
    const after=new URL(request.url).searchParams.get("after")||"";
    const rows=await db().prepare("SELECT id,payload FROM finals_study_items WHERE user_id=? AND course=? AND id>? ORDER BY id LIMIT 50")
      .bind(user.userId,course,after).all<{id:string;payload:string}>();
    return json({account:user.userId,items:rows.results.map(r=>JSON.parse(r.payload)),next:rows.results.length===50?rows.results.at(-1)?.id:null});
  } catch(e){return errorResponse(e)}
}
const MAX_STUDY_BODY_BYTES = 500000;

async function boundedJson(request: Request) {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json") || !request.body) {
    throw new FinalsError("Invalid study update.", 400);
  }
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    const len = Number(trimmed);
    if (!trimmed || !Number.isFinite(len) || len < 0) {
      throw new FinalsError("Invalid study update.", 400);
    }
    if (len > MAX_STUDY_BODY_BYTES) {
      throw new FinalsError("Study update is too large.", 413);
    }
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_STUDY_BODY_BYTES) {
        await reader.cancel();
        throw new FinalsError("Study update is too large.", 413);
      }
      body += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(body + decoder.decode()) as unknown;
    } catch {
      throw new FinalsError("Invalid study update.", 400);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request:Request,{params}:Context) {
  try {
    const {userId}=await requireApiUser(request);
    const {course}=await params;
    if(!validCourse(course))throw new FinalsError("Unknown course.",404);
    const payload=await boundedJson(request);
    const result=z.object({account:z.literal(userId),items:z.array(item).min(1).max(20)}).safeParse(payload);
    if(!result.success||result.data.items.some(i=>i.updatedAt>Date.now()+300000))throw new FinalsError("Refresh to sync these study items.",409);
    const rows=await db().batch(result.data.items.map(i=>db().prepare(
      "INSERT INTO finals_study_items(user_id,course,id,payload,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,course,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at WHERE excluded.updated_at>finals_study_items.updated_at")
      .bind(userId,course,i.id,JSON.stringify(i),i.updatedAt)));
    return json({saved:rows.map(r=>r.meta.changes)});
  }catch(e){return errorResponse(e)}
}
