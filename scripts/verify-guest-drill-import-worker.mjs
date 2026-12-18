import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const server = new URL('../dist/server/', import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== 'index.js' && /\.[cm]?js$/.test(file));
const worker = new Miniflare({ modules: ['index.js', ...chunks].map((file) => ({ type: 'ESModule', path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server), compatibilityDate: '2026-05-15', compatibilityFlags: ['nodejs_compat'],
  d1Databases: { DB: 'guest-drill-fixture' }, r2Buckets: ['BUCKET'] });
try {
  const database = await worker.getD1Database('DB');
  for (const file of (await readdir(new URL('../drizzle/', import.meta.url))).filter((name) => name.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL('../drizzle/' + file, import.meta.url), 'utf8');
    for (const statement of sql.split('--> statement-breakpoint').map((part) => part.trim()).filter(Boolean)) await database.prepare(statement).run();
  }
  const courseData = JSON.parse(await readFile(new URL('../data/pharmacokinetics.json', import.meta.url), 'utf8'));
  const templateData = JSON.parse(await readFile(new URL('../data/calculation-templates.json', import.meta.url), 'utf8'));
  const catalogQuestion = courseData.exams.V6.find(q => q.answer);
  const now = Date.now();
  const headers = (user) => ({ 'oai-authenticated-user-id': user, 'oai-authenticated-user-email': user + '@sites.test' });
  const request = (body, user = 'alice') => worker.dispatchFetch('http://localhost/api/guest/import-drill', {
    method: 'POST', headers: { ...(user ? headers(user) : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const guestAttemptId = async (userId, sourceId) => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${userId}\0guest-attempt-v1\0${sourceId}`)));
    digest[6] = (digest[6] & 0x0f) | 0x50;
    digest[8] = (digest[8] & 0x3f) | 0x80;
    const hex = [...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  const catalogRecord = { id: crypto.randomUUID(), course: 'pharmacokinetics', kind: 'catalog', title: 'Quick drill', mode: 'study',
    createdAt: now - 1000, updatedAt: now - 100, deadline: null, submittedAt: now - 100,
    questionIds: [catalogQuestion.id], answers: { [catalogQuestion.id]: catalogQuestion.answer }, flags: [catalogQuestion.id], checked: [catalogQuestion.id], cursor: 0 };
  const aliceCatalogId = await guestAttemptId('alice', catalogRecord.id);
  const bobCatalogId = await guestAttemptId('bob', catalogRecord.id);
  const payload = { version: 1, records: [catalogRecord] };
  assert.equal((await request(payload, null)).status, 401);
  const imported = await request(payload);
  assert.equal(imported.status, 200, await imported.clone().text());
  assert.deepEqual((await imported.json()).acknowledgedIds, [catalogRecord.id]);
  const importedAttempt = await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceCatalogId,
    { headers: headers('alice') });
  assert.equal(importedAttempt.status, 200);
  const attempt = await importedAttempt.json();
  assert.equal(attempt.score, 1);
  assert.ok(attempt.feedback[catalogQuestion.id].correct);
  assert.deepEqual((await (await request(payload)).json()).acknowledgedIds, [catalogRecord.id]);
  assert.equal((await request({ version: 1, records: [{ ...catalogRecord, id: crypto.randomUUID(), questionIds: ['not-a-catalog-question'] }] })).status, 422);

  const template = templateData.find(({ id, courseId }) => id === 'vancomycin-continuous-auc' && courseId === 'pharmacokinetics');
  const calculationId = 'custom-' + crypto.randomUUID();
  const calculationRecord = { id: crypto.randomUUID(), course: 'pharmacokinetics', kind: 'calculation', title: 'Calculation drill', mode: 'study',
    createdAt: now - 1000, updatedAt: now - 100, deadline: null, submittedAt: now - 100,
    calculations: [{ id: calculationId, templateId: template.id, inputs: { steadyConc: 16 }, objectiveIds: template.objectiveIds }],
    answers: { [calculationId]: { result: 'wrong answer' } }, flags: [], checked: [calculationId], cursor: 0 };
  const aliceCalcId = await guestAttemptId('alice', calculationRecord.id);
  const calcResponse = await request({ version: 1, records: [calculationRecord] });
  assert.equal(calcResponse.status, 200, await calcResponse.clone().text());
  assert.deepEqual((await calcResponse.json()).acknowledgedIds, [calculationRecord.id]);
  const calcAttempt = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceCalcId,
    { headers: headers('alice') })).json();
  assert.equal(calcAttempt.score, 0, 'server regrades calculation response from reconstructed template');
  assert.equal(calcAttempt.feedback[calculationId].fieldResults[0].expected, '384.0');
  assert.equal((await request({ version: 1, records: [{ ...calculationRecord, id: crypto.randomUUID(), calculations: [{ ...calculationRecord.calculations[0], inputs: { steadyConc: 16.1 } }] }] })).status, 422);
  const mixed = { ...catalogRecord, id: crypto.randomUUID(), kind: 'review', title: 'Review drill', flags: [],
    reviewSources: [catalogRecord.id, calculationRecord.id], questionIds: [catalogQuestion.id, calculationId] };
  const aliceMixedId = await guestAttemptId('alice', mixed.id);
  const bobMixedId = await guestAttemptId('bob', mixed.id);
  const mixedPayload = { version: 1, records: [mixed] };
  for (let pass = 0; pass < 2; pass++) {
    const response = await request(mixedPayload);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).acknowledgedIds, [mixed.id]);
  }
  const mixedResult = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceMixedId,
    { headers: headers('alice') })).json();
  assert.equal(mixedResult.total, 2);
  assert.equal(mixedResult.score, 1);
  assert.equal(mixedResult.feedback[calculationId].fieldResults[0].expected, '384.0');
  assert.equal((await request(mixedPayload, 'bob')).status, 404);
  assert.equal((await request({version: 1, records: [{...mixed, id: crypto.randomUUID(), reviewSources: [calculationRecord.id, catalogRecord.id]}]})).status, 422);

  // Second user on shared browser imports the same catalog, calculation, and review drill UUIDs without collision.
  const bobCatalog = await request(payload, 'bob');
  assert.equal(bobCatalog.status, 200, await bobCatalog.clone().text());
  assert.deepEqual((await bobCatalog.json()).acknowledgedIds, [catalogRecord.id]);
  assert.equal((await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceCatalogId,
    { headers: headers('bob') })).status, 404);
  const bobCatalogAttempt = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + bobCatalogId,
    { headers: headers('bob') })).json();
  assert.equal(bobCatalogAttempt.score, 1);
  const bobCalc = await request({ version: 1, records: [calculationRecord] }, 'bob');
  assert.equal(bobCalc.status, 200);
  assert.deepEqual((await bobCalc.json()).acknowledgedIds, [calculationRecord.id]);
  const bobMixed = await request(mixedPayload, 'bob');
  assert.equal(bobMixed.status, 200, await bobMixed.clone().text());
  assert.deepEqual((await bobMixed.json()).acknowledgedIds, [mixed.id]);
  const bobMixedAttempt = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + bobMixedId,
    { headers: headers('bob') })).json();
  assert.equal(bobMixedAttempt.total, 2);
  assert.equal(bobMixedAttempt.score, 1);

  // Legacy / direct account attempt fallback in reviewSources resolution.
  const directId = crypto.randomUUID();
  const directState = { questionIds: [catalogQuestion.id], answers: { [catalogQuestion.id]: catalogQuestion.answer }, flags: [], checked: [], cursor: 0, requiredFields: { [catalogQuestion.id]: [] } };
  await database.prepare(`INSERT INTO finals_attempts
    (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
    VALUES (?,'alice','pharmacokinetics',NULL,NULL,'Direct drill','study',?,?,NULL,?,1,0,?,1)`)
    .bind(directId, now - 2000, now - 1500, now - 1500, JSON.stringify(directState)).run();
  const legacyReview = { ...catalogRecord, id: crypto.randomUUID(), kind: 'review', title: 'Legacy review drill', flags: [],
    reviewSources: [directId], questionIds: [catalogQuestion.id] };
  const legacyReviewRes = await request({ version: 1, records: [legacyReview] }, 'alice');
  assert.equal(legacyReviewRes.status, 200, await legacyReviewRes.clone().text());
  assert.deepEqual((await legacyReviewRes.json()).acknowledgedIds, [legacyReview.id]);

  console.log('Guest drill import worker: auth, user-scoped IDs, atomic scoring, shared-device isolation, legacy review fallback, and retries passed.');
} finally { await worker.dispose(); }
