import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { createGuestStudyFixture } from './fixture-guest-import.mjs';
const server = new URL('../dist/server/', import.meta.url);
const chunks = (await readdir(server, {recursive:true})).filter(f=>f !== 'index.js' && /\.[cm]?js$/.test(f));
const fixture = await createGuestStudyFixture();
const db = fixture.database;
let strippedPhpCatalogCalls = 0;
let outboundSubrequests = 0;
let studyBatchCalls = 0;
let maxBatchStatements = 0;
const signingSecret = 'guest-import-worker-test-signing-secret';
const fixtureOutbound = fixture.outboundService;
fixture.outboundService = async (request) => {
  outboundSubrequests++;
  const url = new URL(request.url);
  if (url.pathname === '/rest/v1/rpc/study_batch') {
    studyBatchCalls++;
    const body = await request.clone().json();
    maxBatchStatements = Math.max(maxBatchStatements, body.statements?.length ?? 0);
  }
  if (url.pathname === '/rest/v1/rpc/course_question_bank') {
    const body = await request.clone().json();
    if (body.course_id === 'public-health-policy') strippedPhpCatalogCalls++;
  }
  return fixtureOutbound(request);
};
const worker = new Miniflare(convertV4MiniflareOptions({modules:['index.js',...chunks].map(file=>({type:'ESModule',path:fileURLToPath(new URL(file,server))})), modulesRoot:fileURLToPath(server), compatibilityDate:'2026-05-15', compatibilityFlags:['nodejs_compat'], r2Buckets:['COURSE_PDFS'], bindings: { ...fixture.bindings, FINALS_GUEST_SIGNING_KEY: signingSecret }, outboundService: fixture.outboundService}));
try {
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
 const request=(path,user,body)=>worker.dispatchFetch('http://localhost'+path,{method:body?'POST':'GET',headers:{...(user?{Cookie:'oucop_access='+user+'-token'}:{}),...(body?{'Content-Type':'application/json',Origin:'http://localhost','Sec-Fetch-Site':'same-origin'}:{})},...(body?{body:JSON.stringify(body)}:{})});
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
 const newerUnflagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-500,updatedAt:now-50,deadline:now+60*60*1000,submittedAt:now-50,answers:{[q2.id]:q2.answer},flags:[],checked:[],cursor:0};
 const newerTargetId=await guestAttemptId('alice',newerUnflagged.id);
 const newerRes=await request('/api/guest/import','alice',{version:1,records:[newerUnflagged]}); assert.equal(newerRes.status,200); assert.deepEqual((await newerRes.json()).acknowledgedIds,[newerUnflagged.id]);
 assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(newerTargetId).first()).review_synced,2,'guest import stores submitted attempts as pending review sync');
 await request('/api/finals/pharmacokinetics?view=review','alice');
 const stateBefore=await db.prepare("SELECT attempt_id,flagged,explicit_flag FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?").bind(q2.id).first();
 assert.equal(stateBefore.attempt_id,newerTargetId); assert.equal(stateBefore.flagged,0);
 const olderFlagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-9000,updatedAt:now-5000,deadline:now+60*60*1000,submittedAt:now-5000,answers:{[q2.id]:q2.answer},flags:[q2.id],checked:[],cursor:0};
 const olderTargetId=await guestAttemptId('alice',olderFlagged.id);
 const olderRes=await request('/api/guest/import','alice',{version:1,records:[olderFlagged]}); assert.equal(olderRes.status,200); assert.deepEqual((await olderRes.json()).acknowledgedIds,[olderFlagged.id]);
 assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderTargetId).first()).review_synced,2);
 const reviewAfter=await (await request('/api/finals/pharmacokinetics?view=review','alice')).json();
 const stateAfter=await db.prepare("SELECT attempt_id,flagged,explicit_flag FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?").bind(q2.id).first();
 assert.equal(stateAfter.flagged,1); assert.equal(stateAfter.attempt_id,newerTargetId);
 const olderAttemptRow=await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderTargetId).first();
 assert.equal(olderAttemptRow.review_synced,1);
 assert.ok(reviewAfter.items.some(x=>x.id===q2.id && x.flagged && x.attemptId===newerTargetId));
 const repeatOlder=await request('/api/guest/import','alice',{version:1,records:[olderFlagged]}); assert.deepEqual((await repeatOlder.json()).acknowledgedIds,[olderFlagged.id]);
 const unflagRes=await request('/api/finals/pharmacokinetics','alice',{action:'review-flag',attemptId:newerTargetId,qid:q2.id,flagged:false}); assert.equal(unflagRes.status,200);
 const evenOlderFlagged={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-15000,updatedAt:now-10000,deadline:now+60*60*1000,submittedAt:now-10000,answers:{[q2.id]:q2.answer},flags:[q2.id],checked:[],cursor:0};
 const evenOlderRes=await request('/api/guest/import','alice',{version:1,records:[evenOlderFlagged]}); assert.equal(evenOlderRes.status,200); assert.deepEqual((await evenOlderRes.json()).acknowledgedIds,[evenOlderFlagged.id]);
 await request('/api/finals/pharmacokinetics?view=review','alice');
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
 const phpBody=await phpRes.clone().json();
 const phpDataStripped=phpRes.status===422 && phpBody.error==='A guest record refers to an unavailable exam.';
 if (phpDataStripped) {
  console.log('Guest import worker: public-health-policy built-in repair check skipped (course data stripped from default build); direct repair covered by verify-guest-import.ts.');
 } else {
  assert.equal(phpRes.status,200,JSON.stringify(phpBody)); assert.deepEqual(phpBody.acknowledgedIds,[phpRecord.id]);
  const phpRow=await db.prepare("SELECT score,state FROM finals_attempts WHERE id=?").bind(phpTargetId).first();
  assert.equal(phpRow.score,1);
  assert.equal(JSON.parse(phpRow.state).gradingRevisions['php-v1-q11'],'php-v1-q11-key-c');
 }
 const phpPool = await worker.dispatchFetch('http://localhost/api/finals/public-health-policy/guest-bank?pool=drills');
 assert.equal(phpPool.status, phpDataStripped ? 404 : 200, phpDataStripped ? 'stripped inactive course guest bank stays unavailable' : 'bundled inactive course guest bank stays available');
 const phpPage = await worker.dispatchFetch('http://localhost/courses/public-health-policy');
 assert.equal(phpPage.status, 200, 'inactive course page remains reachable');
 if (phpDataStripped) assert.equal(strippedPhpCatalogCalls, 0, 'stripped inactive course performs no catalog RPC');

 // Legacy raw-ID row from an interrupted pre-rollout import is migrated and repaired instead of duplicated.
 const premadeState=(record)=>{
  const questions=data.exams[record.version];
  return {questionIds:questions.map(({id})=>id),answers:{...record.answers},flags:[...record.flags],checked:[...record.checked],cursor:record.cursor,
   requiredFields:Object.fromEntries(questions.map(({id,fields})=>[id,fields?.map(({id:field})=>field)??[]]))};
 };
 const q4=data.exams.V1[3];
 const legacyPremade={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-3000,updatedAt:now-2500,
  deadline:null,submittedAt:now-2500,answers:{[q4.id]:q4.answer},flags:[],checked:[],cursor:0};
 const legacyPremadeTarget=await guestAttemptId('alice',legacyPremade.id);
 await db.prepare(`INSERT INTO finals_attempts
  (id,user_id,course,version,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
  VALUES (?,'alice','pharmacokinetics','V1','V1','exam',?,?,NULL,?,0,0,?,2)`)
  .bind(legacyPremade.id,legacyPremade.createdAt,legacyPremade.updatedAt,legacyPremade.submittedAt,JSON.stringify(premadeState(legacyPremade))).run();
 const legacyPremadeRes=await request('/api/guest/import','alice',{version:1,records:[legacyPremade]});
 assert.equal(legacyPremadeRes.status,200,await legacyPremadeRes.clone().text());
 assert.deepEqual((await legacyPremadeRes.json()).acknowledgedIds,[legacyPremade.id]);
 const legacyPremadeRows=await db.prepare(`SELECT id,score,review_synced FROM finals_attempts
  WHERE user_id='alice' AND course='pharmacokinetics' AND id IN (?,?)`).bind(legacyPremade.id,legacyPremadeTarget).all();
 assert.equal(legacyPremadeRows.results.length,1,'legacy raw import row must migrate without a derived duplicate');
 assert.equal(legacyPremadeRows.results[0].id,legacyPremadeTarget);
 assert.equal(legacyPremadeRows.results[0].score,1,'legacy raw import score must be repaired');
 assert.equal(legacyPremadeRows.results[0].review_synced,2,'legacy raw import pending review stays deferred until syncReviewHistory');
 await request('/api/finals/pharmacokinetics?view=review','alice');
 assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(legacyPremadeTarget).first()).review_synced,1);

 // Another user's raw-ID row is preserved and never migrated for a different importer.
 const q5=data.exams.V1[4];
 const bobLegacyPremade={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-3500,updatedAt:now-3200,
  deadline:null,submittedAt:now-3200,answers:{[q5.id]:q5.answer},flags:[],checked:[],cursor:0};
 await db.prepare(`INSERT INTO finals_attempts
  (id,user_id,course,version,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
  VALUES (?,'bob','pharmacokinetics','V1','V1','exam',?,?,NULL,?,0,0,?,1)`)
  .bind(bobLegacyPremade.id,bobLegacyPremade.createdAt,bobLegacyPremade.updatedAt,bobLegacyPremade.submittedAt,JSON.stringify(premadeState(bobLegacyPremade))).run();
 const bobOwnedRes=await request('/api/guest/import','alice',{version:1,records:[bobLegacyPremade]});
 assert.equal(bobOwnedRes.status,200,await bobOwnedRes.clone().text());
 assert.deepEqual((await bobOwnedRes.json()).acknowledgedIds,[bobLegacyPremade.id]);
 const bobOwnedRow=await db.prepare("SELECT user_id,score,review_synced FROM finals_attempts WHERE id=?").bind(bobLegacyPremade.id).first();
 assert.equal(bobOwnedRow.user_id,'bob'); assert.equal(bobOwnedRow.score,0); assert.equal(bobOwnedRow.review_synced,1);
 const aliceOwnedTarget=await guestAttemptId('alice',bobLegacyPremade.id);
 assert.equal((await db.prepare("SELECT user_id,score FROM finals_attempts WHERE id=?").bind(aliceOwnedTarget).first()).score,1);

 // Database-loaded question corrections affect pre-insert scoring and persist gradingRevisions.
 const correctionQuestion=data.exams.V1[2];
 const correctedAnswer=correctionQuestion.answer==='A'?'B':'A';
 const correctionId=crypto.randomUUID();
 const priorCorrection={answer:correctionQuestion.answer,rationale:correctionQuestion.rationale,sources:correctionQuestion.sources};
 const nextCorrection={answer:correctedAnswer,rationale:correctionQuestion.rationale,sources:correctionQuestion.sources};
 await db.prepare(`INSERT INTO finals_question_corrections
  (id,course,subject,question_id,previous_revision,report_id,prior,revision,proofs,created_at)
  VALUES (?,'pharmacokinetics','alice',?,'original',NULL,?,?, '[]',?)`)
  .bind(correctionId,correctionQuestion.id,JSON.stringify(priorCorrection),JSON.stringify(nextCorrection),now).run();
 const dbCorrectionRecord={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-800,updatedAt:now-700,
  deadline:null,submittedAt:now-700,answers:{[correctionQuestion.id]:correctedAnswer},flags:[],checked:[],cursor:0};
 const dbCorrectionTarget=await guestAttemptId('alice',dbCorrectionRecord.id);
 const dbCorrectionRes=await request('/api/guest/import','alice',{version:1,records:[dbCorrectionRecord]});
 assert.equal(dbCorrectionRes.status,200,await dbCorrectionRes.clone().text());
 assert.deepEqual((await dbCorrectionRes.json()).acknowledgedIds,[dbCorrectionRecord.id]);
 const dbCorrectionRow=await db.prepare("SELECT score,state,review_synced FROM finals_attempts WHERE id=?").bind(dbCorrectionTarget).first();
 assert.equal(dbCorrectionRow.score,1,'DB question correction must score before insert');
 assert.equal(JSON.parse(dbCorrectionRow.state).gradingRevisions[correctionQuestion.id],correctionId);
 assert.equal(dbCorrectionRow.review_synced,2);
 await request('/api/finals/pharmacokinetics?view=review','alice');
 assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(dbCorrectionTarget).first()).review_synced,1);
 const bobCorrectionTarget=await guestAttemptId('bob',dbCorrectionRecord.id);
 const bobCorrectionRes=await request('/api/guest/import','bob',{version:1,records:[dbCorrectionRecord]});
 assert.equal(bobCorrectionRes.status,200,await bobCorrectionRes.clone().text());
 const bobCorrectionRow=await db.prepare("SELECT score,state FROM finals_attempts WHERE id=?").bind(bobCorrectionTarget).first();
 assert.equal(bobCorrectionRow.score,0,'user-scoped DB correction must not affect another user');
 assert.equal(JSON.parse(bobCorrectionRow.state).gradingRevisions,undefined);

 // Mismatched legacy raw-ID row is a conflict: no derived duplicate, no acknowledgement, raw row intact.
 const mismatchQuestion=data.exams.V1[5];
 const mismatchRecord={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-4500,updatedAt:now-4200,
  deadline:null,submittedAt:now-4200,answers:{[mismatchQuestion.id]:mismatchQuestion.answer},flags:[],checked:[],cursor:0};
 const mismatchRawState={...premadeState(mismatchRecord),answers:{[mismatchQuestion.id]:mismatchQuestion.answer==='A'?'B':'A'},flags:[mismatchQuestion.id]};
 const mismatchTarget=await guestAttemptId('alice',mismatchRecord.id);
 await db.prepare(`INSERT INTO finals_attempts
  (id,user_id,course,version,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
  VALUES (?,'alice','pharmacokinetics','V1','V1','exam',?,?,NULL,?,0,2,?,1)`)
  .bind(mismatchRecord.id,mismatchRecord.createdAt,mismatchRecord.updatedAt,mismatchRecord.submittedAt,JSON.stringify(mismatchRawState)).run();
 const mismatchRes=await request('/api/guest/import','alice',{version:1,records:[mismatchRecord]});
 assert.equal(mismatchRes.status,200,await mismatchRes.clone().text());
 assert.deepEqual((await mismatchRes.json()).acknowledgedIds,[]);
 const mismatchRows=await db.prepare(`SELECT id,revision,score,review_synced,state FROM finals_attempts
  WHERE user_id='alice' AND course='pharmacokinetics' AND id IN (?,?)`).bind(mismatchRecord.id,mismatchTarget).all();
 assert.equal(mismatchRows.results.length,1,'mismatched legacy raw row must not create a derived duplicate');
 assert.equal(mismatchRows.results[0].id,mismatchRecord.id);
 assert.equal(mismatchRows.results[0].revision,2);
 assert.equal(mismatchRows.results[0].score,0);
 assert.equal(mismatchRows.results[0].review_synced,1);
 assert.equal(mismatchRows.results[0].state,JSON.stringify(mismatchRawState));

 // Concurrent finalize/save during legacy migration: guarded update skips and preserves the live raw row.
 const raceQuestion=data.exams.V1[6];
 const raceRecord={id:crypto.randomUUID(),course:'pharmacokinetics',version:'V1',mode:'exam',createdAt:now-8000,updatedAt:now-7000,
  deadline:null,submittedAt:now-7000,answers:{[raceQuestion.id]:raceQuestion.answer},flags:[],checked:[],cursor:0};
 const raceRawState=premadeState(raceRecord);
 const raceTarget=await guestAttemptId('alice',raceRecord.id);
 await db.prepare(`INSERT INTO finals_attempts
  (id,user_id,course,version,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
  VALUES (?,'alice','pharmacokinetics','V1','V1','exam',?,?,NULL,?,0,2,?,2)`)
  .bind(raceRecord.id,raceRecord.createdAt,raceRecord.updatedAt,raceRecord.submittedAt,JSON.stringify(raceRawState)).run();
 await db.prepare(`INSERT OR REPLACE INTO finals_review_state
  (user_id,course,question_id,attempt_id,flagged,missed,last_submission_at,last_submission_id)
  VALUES ('alice','pharmacokinetics',?,?,0,0,?,?)`)
  .bind(raceQuestion.id,raceRecord.id,raceRecord.submittedAt,raceRecord.id).run();
 const liveSubmitted=now-6000;
 const liveState={...raceRawState,answers:{[raceQuestion.id]:raceQuestion.answer==='A'?'B':'A'},flags:[raceQuestion.id]};
 let raceHookRan=false;
 fixture.setBeforeStudyBatch((statements)=>{
  if (!raceHookRan && statements.some(({query})=>query.includes('UPDATE finals_attempts') && query.includes('SET id='))) {
   raceHookRan=true;
   fixture.sqlite.prepare(`UPDATE finals_attempts SET revision=revision+1,submitted_at=?,updated_at=?,score=?,state=?,review_synced=2
    WHERE id=? AND user_id='alice'`).run(liveSubmitted,liveSubmitted,0,JSON.stringify(liveState),raceRecord.id);
  }
 });
 const raceRes=await request('/api/guest/import','alice',{version:1,records:[raceRecord]});
 fixture.setBeforeStudyBatch(null);
 assert.equal(raceHookRan,true,'race hook must intercept the legacy migration batch');
 assert.equal(raceRes.status,200,await raceRes.clone().text());
 assert.deepEqual((await raceRes.json()).acknowledgedIds,[]);
 const raceRows=await db.prepare(`SELECT id,revision,submitted_at,updated_at,score,review_synced,state FROM finals_attempts
  WHERE user_id='alice' AND course='pharmacokinetics' AND id IN (?,?)`).bind(raceRecord.id,raceTarget).all();
 assert.equal(raceRows.results.length,1,'raced legacy row must not create a derived duplicate');
 assert.equal(raceRows.results[0].id,raceRecord.id);
 assert.equal(raceRows.results[0].revision,3,'concurrent revision must not be overwritten');
 assert.equal(raceRows.results[0].submitted_at,liveSubmitted);
 assert.equal(raceRows.results[0].updated_at,liveSubmitted);
 assert.equal(raceRows.results[0].score,0);
 assert.equal(raceRows.results[0].review_synced,2);
 assert.equal(raceRows.results[0].state,JSON.stringify(liveState));
 assert.equal(await db.prepare(`SELECT id FROM finals_attempts WHERE id=?`).bind(raceTarget).first(),null);
 const raceReview=await db.prepare(`SELECT attempt_id,last_submission_id FROM finals_review_state
  WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?`).bind(raceQuestion.id).first();
 assert.equal(raceReview.attempt_id,raceRecord.id,'review_state must stay on raw ID when migration is skipped');
 assert.equal(raceReview.last_submission_id,raceRecord.id);

 const measure=async (fn)=>{
  const startOutbound=outboundSubrequests;
  const startStudyBatch=studyBatchCalls;
  maxBatchStatements=0;
  const result=await fn();
  return {
   result,
   outbound: outboundSubrequests-startOutbound,
   studyBatch: studyBatchCalls-startStudyBatch,
   maxStatements: maxBatchStatements,
  };
 };

 // Batched 20-chat import: <= 2 study_batch RPC calls, conflict preservation for older updates.
 const objective=data.objectives[0];
 const makeChat=(index,updatedOffset=0)=>({
  id: crypto.randomUUID(),
  course: 'pharmacokinetics',
  title: `Guest chat ${index+1}`,
  createdAt: now-60_000+index*100,
  updatedAt: now-30_000+index*100+updatedOffset,
  messages: [
   { id: crypto.randomUUID(), role: 'student', mode: 'ask', text: `Question ${index+1}`, topic: objective.id },
   { id: crypto.randomUUID(), role: 'tutor', mode: 'ask', text: `Answer ${index+1}` },
  ],
 });
 const twentyChats=Array.from({ length: 20 }, (_, i) => makeChat(i));
 const chatBatchRun=await measure(()=>request('/api/guest/import','alice',{ version: 1, chats: twentyChats }));
 assert.equal(chatBatchRun.result.status,200,await chatBatchRun.result.clone().text());
 const chatBatchBody=await chatBatchRun.result.json();
 assert.deepEqual(chatBatchBody.acknowledgedChatIds,twentyChats.map(({ id }) => id));
 assert.ok(chatBatchRun.studyBatch<=2,`20-chat import must use <= 2 study_batch RPC calls, got ${chatBatchRun.studyBatch}`);
 assert.ok(chatBatchRun.maxStatements<=500,`study_batch statement count must stay <= 500, got ${chatBatchRun.maxStatements}`);

 // Older chat update must remain unacknowledged and preserve newer stored copy.
 const staleChat={ ...twentyChats[0], title: 'Stale title', updatedAt: twentyChats[0].updatedAt-5_000 };
 const staleChatRes=await request('/api/guest/import','alice',{ version: 1, chats: [staleChat] });
 assert.equal(staleChatRes.status,200,await staleChatRes.clone().text());
 assert.deepEqual((await staleChatRes.json()).acknowledgedChatIds,[],'older chat update must remain unacknowledged');

 // Combined 20-record + 20-chat import stays well below SUBREQUEST_TARGET (48).
 const twentyRecords=Array.from({ length: 20 }, (_, i) => ({
  id: crypto.randomUUID(),
  course: 'pharmacokinetics',
  version: 'V1',
  mode: 'exam',
  createdAt: now-50_000+i*100,
  updatedAt: now-40_000+i*100,
  deadline: now+60*60_000,
  submittedAt: now-40_000+i*100,
  answers: { [q.id]: i%2===0 ? q.answer : (q.answer==='A' ? 'B' : 'A') },
  flags: i===0 ? [q.id] : [],
  checked: [],
  cursor: 0,
 }));
 const combinedChats=Array.from({ length: 20 }, (_, i) => makeChat(i+20));
 const combinedRun=await measure(()=>request('/api/guest/import','alice',{ version: 1, records: twentyRecords, chats: combinedChats }));
 assert.equal(combinedRun.result.status,200,await combinedRun.result.clone().text());
 const combinedBody=await combinedRun.result.json();
 assert.deepEqual(combinedBody.acknowledgedIds,twentyRecords.map(({ id }) => id));
 assert.deepEqual(combinedBody.acknowledgedChatIds,combinedChats.map(({ id }) => id));
 assert.ok(combinedRun.outbound<48,`combined 20-record + 20-chat import must stay below SUBREQUEST_TARGET (48), got ${combinedRun.outbound}`);
 assert.ok(combinedRun.maxStatements<=500,`study_batch statement count must stay <= 500, got ${combinedRun.maxStatements}`);

 // Batched 20-attempt generated exam import: <= 5 study_batch RPC calls, chronological review sync, conflict handling.
 const canonical=(value)=>{
  if (value===null || typeof value==='string' || typeof value==='boolean') return JSON.stringify(value);
  if (typeof value==='number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  return '{'+Object.keys(value).filter((key)=>value[key]!==undefined).sort()
   .map((key)=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
 };
 const signGuestExamArtifact=async (artifactPayload)=>{
  const text=canonical(artifactPayload);
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`P2 Finals HMAC v1\0guest-durable-exam-artifact-v1\0${signingSecret}`));
  const hmacKey=await crypto.subtle.importKey('raw',digest,{ name: 'HMAC', hash: 'SHA-256' },false,['sign']);
  const sig=new Uint8Array(await crypto.subtle.sign('HMAC',hmacKey,new TextEncoder().encode(text)));
  return Buffer.from(text,'utf8').toString('base64url')+'.'+Buffer.from(sig).toString('base64url');
 };
 const mcQuestions=data.exams.V1.filter((item)=>!item.fields?.length).slice(0,2).map((item,idx)=>({
  ...item,
  id: `guest-batch-q-${idx+1}`,
  number: idx+1,
  objectiveIds: [objective.id],
  provenance: 'course-evidence',
  sources: item.sources?.length ? item.sources : [{ documentId: data.documents[0].id, page: 1, label: 'Fixture source' }],
 }));
 const artifactId=crypto.randomUUID();
 const artifactToken=await signGuestExamArtifact({
  version: 1,
  kind: 'p2-finals-guest-exam',
  id: artifactId,
  course: 'pharmacokinetics',
  createdAt: now-120_000,
  title: 'Batched 20-Attempt Exam',
  settings: { total: mcQuestions.length, multipleChoice: mcQuestions.length, calculations: 0, mode: 'exam', focus: { kind: 'objectives', ids: [objective.id] } },
  questions: mcQuestions,
 });
 // Send 20 submitted attempts in reverse chronological order so sorting is verified.
 // Latest attempt (index 0 in array, submittedAt = now - 1000) answers q0 correctly; earlier attempts miss q0.
 const q0=mcQuestions[0];
 const wrongAnswer=q0.answer==='A' ? 'B' : 'A';
 const twentyAttempts=Array.from({ length: 20 }, (_, i) => {
  const submittedAt=now-1_000-i*1_000;
  return {
   id: crypto.randomUUID(),
   guestAIId: artifactId,
   mode: 'exam',
   createdAt: submittedAt-500,
   updatedAt: submittedAt,
   deadline: submittedAt+60*60_000,
   submittedAt,
   answers: { [q0.id]: i===0 ? q0.answer : wrongAnswer },
   flags: i===19 ? [q0.id] : [],
   checked: [],
   cursor: 0,
  };
 });
 const examBatchRun=await measure(()=>request('/api/guest/import-exam','alice',{ artifact: artifactToken, attempts: twentyAttempts }));
 assert.equal(examBatchRun.result.status,201,await examBatchRun.result.clone().text());
 const examBatchBody=await examBatchRun.result.json();
 assert.deepEqual(examBatchBody.acknowledgedArtifactIds,[artifactId]);
 assert.deepEqual(examBatchBody.acknowledgedIds,twentyAttempts.map(({ id }) => id));
 assert.equal(Object.keys(examBatchBody.attemptIdMap).length,20);
 assert.ok(examBatchRun.studyBatch<=5,`20-attempt exam import must use <= 5 study_batch RPC calls, got ${examBatchRun.studyBatch}`);
 assert.ok(examBatchRun.maxStatements<=500,`study_batch statement count must stay <= 500, got ${examBatchRun.maxStatements}`);
 const importedExamId=examBatchBody.exam.id;
 const latestAttemptId=examBatchBody.attemptIdMap[twentyAttempts[0].id];
 assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(latestAttemptId).first()).review_synced,2,
  'generated exam attempts defer review replay until chronological sync');
 let examQueue=await (await request('/api/finals/pharmacokinetics?view=review','alice')).json();
 for (let page=0; page<5 && examQueue.importingHistory; page++) examQueue=await (await request('/api/finals/pharmacokinetics?view=review','alice')).json();
 assert.equal(examQueue.importingHistory,false,'generated exam review history finishes syncing');
 const examReviewRow=await db.prepare("SELECT attempt_id,missed,flagged FROM finals_review_state WHERE user_id='alice' AND course='pharmacokinetics' AND question_id=?")
  .bind(q0.id).first();
 assert.equal(examReviewRow.attempt_id,latestAttemptId,'chronological review sync must end on the latest submission');
 assert.equal(examReviewRow.missed,0,'latest submission answered q0 correctly');
 assert.equal(examReviewRow.flagged,1,'flag from earlier submission is preserved');

 // Retry after renaming the saved exam acknowledges matching owned attempts without duplicating rows,
 // while omitting same-timestamp diverged retries from acknowledgment per attempt-parity rules.
 await db.prepare("UPDATE finals_custom_exams SET title='Renamed saved exam' WHERE id=?").bind(importedExamId).run();
 const modifiedAttempt={ ...twentyAttempts[0], answers: { [q0.id]: wrongAnswer } };
 const examRetryRes=await request('/api/guest/import-exam','alice',{ artifact: artifactToken, attempts: [modifiedAttempt, twentyAttempts[1]] });
 assert.equal(examRetryRes.status,201,await examRetryRes.clone().text());
 const examRetryBody=await examRetryRes.json();
 assert.deepEqual(examRetryBody.acknowledgedIds,[twentyAttempts[1].id],'matching owned attempts must be acknowledged on retry while same-timestamp diverged retries are omitted');
 assert.equal(examRetryBody.attemptIdMap[modifiedAttempt.id],undefined,'same-timestamp diverged retry must be omitted from attemptIdMap');
 assert.equal(examRetryBody.attemptIdMap[twentyAttempts[1].id],examBatchBody.attemptIdMap[twentyAttempts[1].id]);
 const exactRetryRes=await request('/api/guest/import-exam','alice',{ artifact: artifactToken, attempts: [twentyAttempts[0]] });
 assert.equal(exactRetryRes.status,201,await exactRetryRes.clone().text());
 const exactRetryBody=await exactRetryRes.json();
 assert.deepEqual(exactRetryBody.acknowledgedIds,[twentyAttempts[0].id],'exact owned retry must be acknowledged so GuestMerge clears local copies');
 assert.equal(exactRetryBody.attemptIdMap[twentyAttempts[0].id],examBatchBody.attemptIdMap[twentyAttempts[0].id]);

 // Conflicting stored exam owned by a different user returns 409.
 await db.prepare("UPDATE finals_custom_exams SET user_id='other-user' WHERE id=?").bind(importedExamId).run();
 const conflictingExamRes=await request('/api/guest/import-exam','alice',{ artifact: artifactToken, attempts: [] });
 assert.equal(conflictingExamRes.status,409,'cross-user stored exam conflict must return 409');

 console.log(`Guest import worker: passed (20-chat study_batch=${chatBatchRun.studyBatch}, 20-record+20-chat outbound=${combinedRun.outbound}, 20-attempt exam study_batch=${examBatchRun.studyBatch}).`);
} finally {await worker.dispose();}
