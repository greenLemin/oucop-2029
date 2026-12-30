import {z} from "zod";
import {getApiAccount} from "@/app/account";
import {findCourse} from "@/lib/finals/catalog";
import {db, json, FinalsError, errorResponse, requireApiUser} from "@/lib/finals/db";
import {parseMediaType, readBoundedText} from "@/lib/bounded-body";
import {safeStudyLink} from "@/lib/finals/study-items";
export const dynamic="force-dynamic";
type Context={params:Promise<{course:string}>};
const MAX_STUDY_BODY_BYTES=500_000;
const link=z.string().max(1900).refine(safeStudyLink);
const stamp=z.number().int().nonnegative();
const occlusionMask=z.object({
  id:z.string().min(1).max(80),
  x:z.number().finite().min(0).lt(1),
  y:z.number().finite().min(0).lt(1),
  w:z.number().finite().gt(0).max(1),
  h:z.number().finite().gt(0).max(1),
  label:z.string().max(200).optional(),
}).refine(m=>m.x+m.w<=1&&m.y+m.h<=1,{message:"Mask coordinates out of bounds"});
const occlusion=z.object({
  documentId:z.string().min(1).max(200),
  page:z.number().int().min(1).max(10000),
  mode:z.literal("hide_all_guess_one"),
  activeMaskId:z.string().min(1).max(80),
  masks:z.array(occlusionMask).min(1).max(20),
}).refine(o=>{
  const ids=new Set(o.masks.map(m=>m.id));
  return ids.size===o.masks.length&&ids.has(o.activeMaskId);
},{message:"Invalid occlusion mask set"});
const item=z.object({
  id:z.string().min(1).max(260),kind:z.enum(["card","guide","quiz","note","plan","bookmark"]),
  title:z.string().max(4000),body:z.string().max(65000),href:link.optional(),
  sources:z.array(z.object({id:z.string().max(24).optional(),label:z.string().max(800),href:link,excerpt:z.string().max(1000).optional()})).max(25).optional(),
  objectiveIds:z.array(z.string().max(120)).max(100).optional(),
  occlusion:occlusion.optional(),
  dueAt:stamp.optional(),streak:stamp.optional(),
  ease:z.number().min(1.3).max(5).optional(),intervalDays:z.number().min(0).max(3650).optional(),
  lapses:stamp.optional(),lastReviewedAt:stamp.optional(),
  suspended:z.boolean().optional(),category:z.string().max(100).optional(),confidence:z.number().min(1).max(5).optional(),
  completed:z.array(z.string().max(200)).max(50).optional(),examDate:z.string().max(10).optional(),
  minutes:z.number().int().min(1).max(240).optional(),updatedAt:stamp,deleted:z.boolean().optional(),
}).refine(i=>!i.occlusion||i.kind==="card",{message:"Occlusion is only supported on flashcards"});
export async function GET(request:Request,{params}:Context) {
  try {
    const {course}=await params;
    if(!findCourse(course))throw new FinalsError("Unknown course.",404);
    const user=await getApiAccount();
    if(!user)return json({account:null,items:[]});
    const after=new URL(request.url).searchParams.get("after")||"";
    const rows=await db().prepare("SELECT id,payload FROM finals_study_items WHERE user_id=? AND course=? AND id>? ORDER BY id LIMIT 50")
      .bind(user.userId,course,after).all<{id:string;payload:string}>();
    return json({account:user.userId,items:rows.results.map(r=>JSON.parse(r.payload)),next:rows.results.length===50?rows.results.at(-1)?.id:null});
  } catch(e){return errorResponse(e)}
}
async function boundedJson(request:Request) {
  if(parseMediaType(request.headers.get("content-type"))!=="application/json")
    throw new FinalsError("Invalid study update.",400);
  const body=await readBoundedText(request,MAX_STUDY_BODY_BYTES);
  if(!body.ok) {
    if(body.status===413)throw new FinalsError("This request is too large.",413);
    throw new FinalsError("Invalid study update.",400);
  }
  try {return JSON.parse(body.text) as unknown;}
  catch {throw new FinalsError("Invalid study update.",400);}
}
export async function POST(request:Request,{params}:Context) {
  try {
    const {userId}=await requireApiUser(request);
    const {course}=await params;
    const courseEntry=findCourse(course);
    if(!courseEntry)throw new FinalsError("Unknown course.",404);
    const result=z.object({account:z.literal(userId),items:z.array(item).min(1).max(20)}).safeParse(await boundedJson(request));
    if(!result.success||result.data.items.some(i=>i.updatedAt>Date.now()+300000))throw new FinalsError("Refresh to sync these study items.",409);
    const documentsById=new Map(courseEntry.data.documents.map(doc=>[doc.id,doc]));
    for(const entry of result.data.items) {
      if(!entry.occlusion)continue;
      const doc=documentsById.get(entry.occlusion.documentId);
      if(!doc)throw new FinalsError("Unknown course document for occlusion card.",400);
      if(doc.pages>0&&entry.occlusion.page>doc.pages)throw new FinalsError("Slide page is out of range for this document.",400);
    }
    const rows=await db().batch(result.data.items.map(i=>db().prepare(
      "INSERT INTO finals_study_items(user_id,course,id,payload,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,course,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at WHERE excluded.updated_at>finals_study_items.updated_at")
      .bind(userId,course,i.id,JSON.stringify(i),i.updatedAt)));
    return json({saved:rows.map(r=>r.meta.changes)});
  }catch(e){return errorResponse(e)}
}
