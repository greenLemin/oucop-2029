import { COPY } from "@/lib/copy";
import { db } from "@/lib/finals/db";
import { courses,findCourse } from "@/lib/finals/catalog";
import { generationCorpusReady } from "@/lib/finals/corpus";
import { chatConfiguration } from "@/lib/chat/models";

// Render only inside the owner-ID-gated maintenance page. No student content or IDs.
export async function AiOverview(){
  const [registry,coverage,active,minute]=await Promise.all([
    chatConfiguration(),
    Promise.all(courses.map(async c=>({title:c.title,ready:await generationCorpusReady({course:c.id,data:findCourse(c.id)!.data}).catch(()=>false)}))),
    db().prepare("SELECT count(*) FROM finals_ai_active WHERE scope_key='global' AND expires_at>unixepoch()*1000").first<number>("count(*)"),
    db().prepare("SELECT count(*) FROM finals_ai_admissions WHERE scope_key='global' AND window_start=(unixepoch()/60)*60000").first<number>("count(*)")
  ]);
  return <details className="panel"><summary>AI status and course coverage</summary>
    <p>{active??0} active requests · {minute??0} calls admitted this minute</p>
    <p>Last model checks · {registry.models.map(m=>m.label+" ("+m.status+")").join(", ")}</p>
    <p>{registry.embedding?.alias?COPY.aiOverview.smartSearchVerified:COPY.aiOverview.textSearchAvailable} · A model check does not guarantee current availability.</p>
    <ul>{coverage.map(c=><li key={c.title}>{c.title} · {c.ready?"Current index":"Check index or use bundled pages"}</li>)}</ul>
  </details>;
}
