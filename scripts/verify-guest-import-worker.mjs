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
 const guestAttemptId=async (userId,sourceId)=>{
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`${userId}\0guest-attempt-v1\0${sourceId}`)));
  digest[6]=(digest[6]&0x0f)|0x50; digest[8]=(digest[8]&0x3f)|0x80;
  const hex=[...digest.subarray(0,16)].map((byte)=>byte.toString(16).padStart(2,'0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
 };
 const record={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-1000,updatedAt:now-100,deadline:now+60*60*1000,submittedAt:now-100,answers:{[q.id]:q.answer},flags:[q.id],checked:[],cursor:0};
 const aliceRecordId=await guestAttemptId('alice',record.id);
 const bobRecordId=await guestAttemptId('bob',record.id);
 assert.notEqual(aliceRecordId,bobRecordId);
 const request=(path,user,body)=>worker.dispatchFetch('http://localhost'+path,{method:body?'POST':'GET',headers:{...(user?{'oai-authenticated-user-id':user,'oai-authenticated-user-email':user+'@sites.test'}:{}),...(body?{'Content-Type':'application/json','Origin':'http://localhost'}:{})},...(body?{body:JSON.stringify(body)}:{})});
 const payload={version:1,records:[record]};
 assert.equal((await request('/api/guest/import',null,payload)).status,401);
 const imported=await request('/api/guest/import','alice',payload); assert.equal(imported.status,200,await imported.clone().text()); assert.deepEqual((await imported.json()).acknowledgedIds,[record.id]);
 const attempt=await request('/api/finals/pharmacokinetics?view=attempt&id='+aliceRecordId,'alice'); assert.equal(attempt.status,200); const result=await attempt.json(); assert.equal(result.score,1); assert.ok(result.feedback[q.id].correct);
 assert.equal((await request('/api/finals/pharmacokinetics?view=attempt&id='+aliceRecordId,'bob')).status,404);
 const review=await (await request('/api/finals/pharmacokinetics?view=review','alice')).json(); assert.ok(review.items.some(x=>x.id===q.id && x.flagged));
 const repeat=await request('/api/guest/import','alice',payload); assert.deepEqual((await repeat.json()).acknowledgedIds,[record.id]);
 const conflict=await request('/api/guest/import','alice',{version:1,records:[{...record,answers:{},updatedAt:now}]}); assert.deepEqual((await conflict.json()).acknowledgedIds,[]);
 const other=await request('/api/guest/import','bob',payload); assert.equal(other.status,200); assert.deepEqual((await other.json()).acknowledgedIds,[record.id]);
 const bobAttempt=await request('/api/finals/pharmacokinetics?view=attempt&id='+bobRecordId,'bob'); assert.equal(bobAttempt.status,200); assert.equal((await bobAttempt.json()).score,1);
 const open={...record,id:crypto.randomUUID(),submittedAt:null,answers:{},flags:[],updatedAt:now};
 const openTargetId=await guestAttemptId('alice',open.id);
 const openResult=await request('/api/guest/import','alice',{version:1,records:[open]}); assert.deepEqual((await openResult.json()).acknowledgedIds,[open.id]);
 const opened=await (await request('/api/finals/pharmacokinetics?view=attempt&id='+openTargetId,'alice')).json(); assert.equal(opened.deadline,open.deadline); assert.equal(opened.submittedAt,null);

 const q2=data.exams.V1[1];
 const newerUnflagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-4000,updatedAt:now-2000,deadline:now+60*60*1000,submittedAt:now-2000,answers:{[q2.id]:q2.answer},flags:[],checked:[],cursor:0};
 const newerTargetId=await guestAttemptId('alice',newerUnflagged.id);
 const newerRes=await request('/api/guest/import','alice',{version:1,records:[newerUnflagged]}); assert.equal(newerRes.status,200); assert.deepEqual((await newerRes.json()).acknowledgedIds,[newerUnflagged.id]);
 const stateBefore=await db.prepare("SELECT attempt_id,flagged,explicit_flag FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?").bind(q2.id).first();
 assert.equal(stateBefore.attempt_id,newerTargetId); assert.equal(stateBefore.flagged,0);
 const olderFlagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-9000,updatedAt:now-5000,deadline:now+60*60*1000,submittedAt:now-5000,answers:{[q2.id]:q2.answer},flags:[q2.id],checked:[],cursor:0};
 const olderTargetId=await guestAttemptId('alice',olderFlagged.id);
 const olderRes=await request('/api/guest/import','alice',{version:1,records:[olderFlagged]}); assert.equal(olderRes.status,200); assert.deepEqual((await olderRes.json()).acknowledgedIds,[olderFlagged.id]);
 const stateAfter=await db.prepare("SELECT attempt_id,flagged,explicit_flag FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?").bind(q2.id).first();
 assert.equal(stateAfter.flagged,1); assert.equal(stateAfter.attempt_id,newerTargetId);
 const olderAttemptRow=await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderTargetId).first();
 assert.equal(olderAttemptRow.review_synced,1);
 const reviewAfter=await (await request('/api/finals/pharmacokinetics?view=review','alice')).json();
 assert.ok(reviewAfter.items.some(x=>x.id===q2.id && x.flagged && x.attemptId===newerTargetId));
 const repeatOlder=await request('/api/guest/import','alice',{version:1,records:[olderFlagged]}); assert.deepEqual((await repeatOlder.json()).acknowledgedIds,[olderFlagged.id]);
 const unflagRes=await request('/api/finals/pharmacokinetics','alice',{action:'review-flag',attemptId:newerTargetId,qid:q2.id,flagged:false}); assert.equal(unflagRes.status,200);
 const evenOlderFlagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-15000,updatedAt:now-10000,deadline:now+60*60*1000,submittedAt:now-10000,answers:{[q2.id]:q2.answer},flags:[q2.id],checked:[],cursor:0};
 const evenOlderRes=await request('/api/guest/import','alice',{version:1,records:[evenOlderFlagged]}); assert.equal(evenOlderRes.status,200); assert.deepEqual((await evenOlderRes.json()).acknowledgedIds,[evenOlderFlagged.id]);
 const stateAfterUnflag=await db.prepare("SELECT attempt_id,flagged,explicit_flag FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?").bind(q2.id).first();
 assert.equal(stateAfterUnflag.flagged,0); assert.equal(stateAfterUnflag.explicit_flag,1); assert.equal(stateAfterUnflag.attempt_id,newerTargetId);

 // Interrupted import simulated by review_synced=2: syncReviewHistory transitions review_synced=1 while keeping the atomic score.
 await db.prepare("UPDATE finals_attempts SET review_synced=2 WHERE id=?").bind(aliceRecordId).run();
 await request('/api/finals/pharmacokinetics?view=review','alice');
 const syncedRow=await db.prepare("SELECT score,review_synced FROM finals_attempts WHERE id=?").bind(aliceRecordId).first();
 assert.equal(syncedRow.score,1); assert.equal(syncedRow.review_synced,1);

 // Previously frozen submitted attempt with score=NULL and no active corrections heals via reconcileScore.
 const frozenId=crypto.randomUUID();
 const frozenState={questionIds:data.exams.V1.map(({id})=>id),answers:{[q.id]:q.answer},flags:[],checked:[],cursor:0,requiredFields:Object.fromEntries(data.exams.V1.map(({id,fields})=>[id,fields?.map(({id:field})=>field)??[]]))};
 await db.prepare(`INSERT INTO finals_attempts (id,user_id,course,version,title,mode,created_at,updated_at,submitted_at,score,revision,state,review_synced)
  VALUES (?,'alice','pharmacokinetics','V1','V1','exam',?,?,?,NULL,0,?,1)`)
  .bind(frozenId,now-5000,now-4000,now-4000,JSON.stringify(frozenState)).run();
 const healedAttempt=await (await request('/api/finals/pharmacokinetics?view=attempt&id='+frozenId,'alice')).json();
 assert.equal(healedAttempt.score,1);
 const healedDbRow=await db.prepare("SELECT score FROM finals_attempts WHERE id=?").bind(frozenId).first();
 assert.equal(healedDbRow.score,1);

 // Question corrections apply before insert and persist gradingRevisions.
 const phpRecord={id:crypto.randomUUID(),course:'public-health-policy',version:'V1',mode:'exam',createdAt:now-2000,updatedAt:now-1000,deadline:null,submittedAt:now-1000,answers:{'php-v1-q11':'C'},flags:[],checked:[],cursor:0};
 const phpTargetId=await guestAttemptId('alice',phpRecord.id);
 const phpRes=await request('/api/guest/import','alice',{version:1,records:[phpRecord]});
 assert.equal(phpRes.status,200); assert.deepEqual((await phpRes.json()).acknowledgedIds,[phpRecord.id]);
 const phpRow=await db.prepare("SELECT score,state FROM finals_attempts WHERE id=?").bind(phpTargetId).first();
 assert.equal(phpRow.score,1);
 assert.equal(JSON.parse(phpRow.state).gradingRevisions['php-v1-q11'],'php-v1-q11-key-c');

 console.log('Guest import worker: authentication, atomic scoring, user-scoped IDs, review, retries, conflict isolation, null-score reconciliation and deadline passed.');
} finally {await worker.dispose();}
