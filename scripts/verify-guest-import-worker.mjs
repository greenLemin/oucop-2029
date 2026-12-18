import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
const server = new URL('../dist/server/', import.meta.url);
const chunks = (await readdir(server, {recursive:true})).filter(f=>f !== 'index.js' && /\.[cm]?js$/.test(f));
const worker = new Miniflare({modules:['index.js',...chunks].map(file=>({type:'ESModule',path:fileURLToPath(new URL(file,server))})), modulesRoot:fileURLToPath(server), compatibilityDate:'2026-05-15', compatibilityFlags:['nodejs_compat'], d1Databases:{DB:'guest-import-fixture'},r2Buckets:['BUCKET']});
try {
 const db=await worker.getD1Database('DB');
 for (const file of (await readdir(new URL('../drizzle/',import.meta.url))).filter(x=>x.endsWith('.sql')).sort()) {
  const sql=await readFile(new URL('../drizzle/'+file,import.meta.url),'utf8');
  for(const stmt of sql.split('--> statement-breakpoint').map(x=>x.trim()).filter(Boolean)) await db.prepare(stmt).run();
 }
 const data=JSON.parse(await readFile(new URL('../data/pharmacokinetics.json',import.meta.url),'utf8'));
 const q=data.exams.V1[0]; const now=Date.now();
 const record={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-1000,updatedAt:now-100,deadline:now+60*60*1000,submittedAt:now-100,answers:{[q.id]:q.answer},flags:[q.id],checked:[],cursor:0};
 const request=(path,user,body)=>worker.dispatchFetch('http://localhost'+path,{method:body?'POST':'GET',headers:{...(user?{'oai-authenticated-user-id':user,'oai-authenticated-user-email':user+'@sites.test'}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
 const payload={version:1,records:[record]};
 assert.equal((await request('/api/guest/import',null,payload)).status,401);
 const imported=await request('/api/guest/import','alice',payload); assert.equal(imported.status,200,await imported.clone().text()); assert.deepEqual((await imported.json()).acknowledgedIds,[record.id]);
 const attempt=await request('/api/finals/pharmacokinetics?view=attempt&id='+record.id,'alice'); assert.equal(attempt.status,200); const result=await attempt.json(); assert.equal(result.score,1); assert.ok(result.feedback[q.id].correct);
 assert.equal((await request('/api/finals/pharmacokinetics?view=attempt&id='+record.id,'bob')).status,404);
 const review=await (await request('/api/finals/pharmacokinetics?view=review','alice')).json(); assert.ok(review.items.some(x=>x.id===q.id && x.flagged));
 const repeat=await request('/api/guest/import','alice',payload); assert.deepEqual((await repeat.json()).acknowledgedIds,[record.id]);
 const conflict=await request('/api/guest/import','alice',{version:1,records:[{...record,answers:{},updatedAt:now}]}); assert.deepEqual((await conflict.json()).acknowledgedIds,[]);
 const other=await request('/api/guest/import','bob',payload); assert.deepEqual((await other.json()).acknowledgedIds,[]);
 const open={...record,id:crypto.randomUUID(),submittedAt:null,answers:{},flags:[],updatedAt:now};
 const openResult=await request('/api/guest/import','alice',{version:1,records:[open]}); assert.deepEqual((await openResult.json()).acknowledgedIds,[open.id]);
 const opened=await (await request('/api/finals/pharmacokinetics?view=attempt&id='+open.id,'alice')).json(); assert.equal(opened.deadline,open.deadline); assert.equal(opened.submittedAt,null);
 const legacy={...record,id:crypto.randomUUID(),createdAt:now-2000,updatedAt:now-200,submittedAt:now-200};
 const legacyState={questionIds:data.exams.V1.map(({id})=>id),answers:legacy.answers,flags:legacy.flags,checked:legacy.checked,cursor:legacy.cursor,requiredFields:Object.fromEntries(data.exams.V1.map(({id,fields})=>[id,fields?.map(({id:field})=>field)??[]]))};
 await db.prepare(`INSERT INTO finals_attempts (id,user_id,course,version,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .bind(legacy.id,'alice',legacy.course,legacy.version,'Practice Exam V1',legacy.mode,legacy.createdAt,legacy.updatedAt,legacy.deadline,legacy.submittedAt,null,0,JSON.stringify(legacyState),1).run();
 const legacyOther=await request('/api/guest/import','bob',{version:1,records:[legacy]}); assert.deepEqual((await legacyOther.json()).acknowledgedIds,[]);
 const beforeHeal=await db.prepare('SELECT score,review_synced FROM finals_attempts WHERE id=? AND user_id=?').bind(legacy.id,'alice').first();
 assert.equal(beforeHeal.score,null); assert.equal(beforeHeal.review_synced,1);
 const healed=await request('/api/guest/import','alice',{version:1,records:[legacy]}); assert.equal(healed.status,200,await healed.clone().text()); assert.deepEqual((await healed.json()).acknowledgedIds,[legacy.id]);
 const healedAttempt=await (await request('/api/finals/pharmacokinetics?view=attempt&id='+legacy.id,'alice')).json(); assert.equal(healedAttempt.score,1);
 const afterHeal=await db.prepare('SELECT score,review_synced FROM finals_attempts WHERE id=? AND user_id=?').bind(legacy.id,'alice').first();
 assert.equal(afterHeal.score,1); assert.equal(afterHeal.review_synced,1);
 assert.equal((await request('/api/finals/pharmacokinetics?view=attempt&id='+legacy.id,'bob')).status,404);

 const q2=data.exams.V1[1];
 const newerUnflagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-4000,updatedAt:now-2000,deadline:now+60*60*1000,submittedAt:now-2000,answers:{[q2.id]:q2.answer},flags:[],checked:[],cursor:0};
 const newerRes=await request('/api/guest/import','alice',{version:1,records:[newerUnflagged]}); assert.equal(newerRes.status,200); assert.deepEqual((await newerRes.json()).acknowledgedIds,[newerUnflagged.id]);
 const stateBefore=await db.prepare("SELECT attempt_id,flagged,explicit_flag FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?").bind(q2.id).first();
 assert.equal(stateBefore.attempt_id,newerUnflagged.id); assert.equal(stateBefore.flagged,0);
 const olderFlagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-9000,updatedAt:now-5000,deadline:now+60*60*1000,submittedAt:now-5000,answers:{[q2.id]:q2.answer},flags:[q2.id],checked:[],cursor:0};
 const olderRes=await request('/api/guest/import','alice',{version:1,records:[olderFlagged]}); assert.equal(olderRes.status,200); assert.deepEqual((await olderRes.json()).acknowledgedIds,[olderFlagged.id]);
 const stateAfter=await db.prepare("SELECT attempt_id,flagged,explicit_flag FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?").bind(q2.id).first();
 assert.equal(stateAfter.flagged,1); assert.equal(stateAfter.attempt_id,newerUnflagged.id);
 const olderAttemptRow=await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderFlagged.id).first();
 assert.equal(olderAttemptRow.review_synced,1);
 const reviewAfter=await (await request('/api/finals/pharmacokinetics?view=review','alice')).json();
 assert.ok(reviewAfter.items.some(x=>x.id===q2.id && x.flagged && x.attemptId===newerUnflagged.id));
 const repeatOlder=await request('/api/guest/import','alice',{version:1,records:[olderFlagged]}); assert.deepEqual((await repeatOlder.json()).acknowledgedIds,[olderFlagged.id]);
 const unflagRes=await request('/api/finals/pharmacokinetics','alice',{action:'review-flag',attemptId:newerUnflagged.id,qid:q2.id,flagged:false}); assert.equal(unflagRes.status,200);
 const evenOlderFlagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-15000,updatedAt:now-10000,deadline:now+60*60*1000,submittedAt:now-10000,answers:{[q2.id]:q2.answer},flags:[q2.id],checked:[],cursor:0};
 const evenOlderRes=await request('/api/guest/import','alice',{version:1,records:[evenOlderFlagged]}); assert.equal(evenOlderRes.status,200); assert.deepEqual((await evenOlderRes.json()).acknowledgedIds,[evenOlderFlagged.id]);
 const stateAfterUnflag=await db.prepare("SELECT attempt_id,flagged,explicit_flag FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?").bind(q2.id).first();
 assert.equal(stateAfterUnflag.flagged,0); assert.equal(stateAfterUnflag.explicit_flag,1); assert.equal(stateAfterUnflag.attempt_id,newerUnflagged.id);
 console.log('Guest import worker: authentication, regrading, review, retries, legacy score repair, conflict isolation and deadline passed.');
} finally {await worker.dispose();}
