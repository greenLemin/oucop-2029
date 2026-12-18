import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
const server = new URL('../dist/server/', import.meta.url);
const chunks = (await readdir(server, {recursive:true})).filter(f=>f !== 'index.js' && /\.[cm]?js$/.test(f));
let db;
const worker = new Miniflare({
 modules:['index.js',...chunks].map(file=>({type:'ESModule',path:fileURLToPath(new URL(file,server))})),
 modulesRoot:fileURLToPath(server),
 compatibilityDate:'2026-05-15',
 compatibilityFlags:['nodejs_compat'],
 d1Databases:{DB:'guest-import-fixture'},
 r2Buckets:['BUCKET'],
 bindings:{SUPABASE_URL:'http://supabase.test',SUPABASE_SECRET_KEY:'service-role-test'},
 async outboundService(req){
  const url=new URL(req.url);
  if(url.pathname==='/auth/v1/user'){
   const token=req.headers.get('authorization')?.replace(/^Bearer\s+/i,'');
   if(!token) return Response.json({message:'Unauthorized'},{status:401});
   return Response.json({id:token,email:token+'@sites.test',email_confirmed_at:'2026-01-01T00:00:00Z',app_metadata:{}});
  }
  if(url.pathname==='/rest/v1/rpc/study_batch'){
   const {statements}=await req.json();
   const out=[];
   for(const {query,args} of statements){
    const bound=[];
    const sql=query
     .replace(/\(\$1->>?(\d+)\)(?:::bigint)?/g,(_,i)=>{bound.push(args[Number(i)]);return '?';})
     .replace(/jsonb_array_elements_text\(\?::jsonb\)/g,'json_each(?)')
     .replace(/\bGREATEST\(/g,'MAX(')
     .replace(/\bLEAST\(/g,'MIN(');
    const res=await db.prepare(sql).bind(...bound).all();
    out.push({results:res.results??[],meta:{changes:res.meta?.changes??0},success:true});
   }
   return Response.json(out);
  }
  return new Response('Not found',{status:404});
 },
});
try {
 db=await worker.getD1Database('DB');
 for (const file of (await readdir(new URL('../drizzle/',import.meta.url))).filter(x=>x.endsWith('.sql')).sort()) {
  const sql=await readFile(new URL('../drizzle/'+file,import.meta.url),'utf8');
  for(const stmt of sql.split('--> statement-breakpoint').map(x=>x.trim()).filter(Boolean)) await db.prepare(stmt).run();
 }
 const data=JSON.parse(await readFile(new URL('../data/pharmacokinetics.json',import.meta.url),'utf8'));
 const q=data.exams.V1[0]; const now=Date.now();
 const record={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-1000,updatedAt:now-100,deadline:now+60*60*1000,submittedAt:now-100,answers:{[q.id]:q.answer},flags:[q.id],checked:[],cursor:0};
 const request=(path,user,body)=>worker.dispatchFetch('http://localhost'+path,{method:body?'POST':'GET',headers:{...(user?{cookie:'oucop_access='+user}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
 const payload={version:1,records:[record]};
 assert.equal((await request('/api/guest/import',null,payload)).status,401);
 const imported=await request('/api/guest/import','alice',payload); assert.equal(imported.status,200,await imported.clone().text());
 const aliceBody=await imported.json(); assert.deepEqual(aliceBody.acknowledgedIds,[record.id]);
 const aliceId=aliceBody.importedIds?.[record.id]; assert.equal(typeof aliceId,'string'); assert.notEqual(aliceId,record.id);
 const attempt=await request('/api/finals/pharmacokinetics?view=attempt&id='+aliceId,'alice'); assert.equal(attempt.status,200); const result=await attempt.json(); assert.equal(result.score,1); assert.ok(result.feedback[q.id].correct);
 assert.equal((await request('/api/finals/pharmacokinetics?view=attempt&id='+aliceId,'bob')).status,404);
 const review=await (await request('/api/finals/pharmacokinetics?view=review','alice')).json(); assert.ok(review.items.some(x=>x.id===q.id && x.flagged));
 const repeat=await request('/api/guest/import','alice',payload); const repeatBody=await repeat.json(); assert.deepEqual(repeatBody.acknowledgedIds,[record.id]); assert.equal(repeatBody.importedIds?.[record.id],aliceId);
 const conflict=await request('/api/guest/import','alice',{version:1,records:[{...record,answers:{},updatedAt:now}]}); const conflictBody=await conflict.json(); assert.deepEqual(conflictBody.acknowledgedIds,[]); assert.deepEqual(conflictBody.importedIds,{});
 const other=await request('/api/guest/import','bob',payload); assert.equal(other.status,200,await other.clone().text());
 const bobBody=await other.json(); assert.deepEqual(bobBody.acknowledgedIds,[record.id]);
 const bobId=bobBody.importedIds?.[record.id]; assert.equal(typeof bobId,'string'); assert.notEqual(bobId,record.id); assert.notEqual(bobId,aliceId);
 const bobAttempt=await request('/api/finals/pharmacokinetics?view=attempt&id='+bobId,'bob'); assert.equal(bobAttempt.status,200); assert.equal((await bobAttempt.json()).score,1);
 assert.equal((await request('/api/finals/pharmacokinetics?view=attempt&id='+bobId,'alice')).status,404);
 assert.equal((await request('/api/finals/pharmacokinetics?view=attempt&id='+aliceId,'bob')).status,404);
 const open={...record,id:crypto.randomUUID(),submittedAt:null,answers:{},flags:[],updatedAt:now};
 const openResult=await request('/api/guest/import','alice',{version:1,records:[open]}); const openBody=await openResult.json(); assert.deepEqual(openBody.acknowledgedIds,[open.id]);
 const opened=await (await request('/api/finals/pharmacokinetics?view=attempt&id='+openBody.importedIds[open.id],'alice')).json(); assert.equal(opened.deadline,open.deadline); assert.equal(opened.submittedAt,null);
 console.log('Guest import worker: authentication, regrading, review, retries, conflict isolation and deadline passed.');
} finally {await worker.dispose();}
