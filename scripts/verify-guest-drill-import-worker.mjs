import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const server = new URL('../dist/server/', import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== 'index.js' && /\.[cm]?js$/.test(file));
let database;
const worker = new Miniflare({ modules: ['index.js', ...chunks].map((file) => ({ type: 'ESModule', path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server), compatibilityDate: '2026-05-15', compatibilityFlags: ['nodejs_compat'],
  d1Databases: { DB: 'guest-drill-fixture' }, r2Buckets: ['BUCKET'],
  bindings: { SUPABASE_URL: 'http://supabase.test', SUPABASE_SECRET_KEY: 'service-role-test' },
  async outboundService(req) {
    const url = new URL(req.url);
    if (url.pathname === '/auth/v1/user') {
      const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
      if (!token) return Response.json({ message: 'Unauthorized' }, { status: 401 });
      return Response.json({ id: token, email: token + '@sites.test', email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: {} });
    }
    if (url.pathname === '/rest/v1/rpc/study_batch') {
      const { statements } = await req.json();
      const out = [];
      for (const { query, args } of statements) {
        const bound = [];
        const sql = query
          .replace(/\(\$1->>?(\d+)\)(?:::bigint)?/g, (_, i) => { bound.push(args[Number(i)]); return '?'; })
          .replace(/jsonb_array_elements_text\(\?::jsonb\)/g, 'json_each(?)')
          .replace(/\bGREATEST\(/g, 'MAX(')
          .replace(/\bLEAST\(/g, 'MIN(');
        const res = await database.prepare(sql).bind(...bound).all();
        out.push({ results: res.results ?? [], meta: { changes: res.meta?.changes ?? 0 }, success: true });
      }
      return Response.json(out);
    }
    return new Response('Not found', { status: 404 });
  } });
try {
  database = await worker.getD1Database('DB');
  for (const file of (await readdir(new URL('../drizzle/', import.meta.url))).filter((name) => name.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL('../drizzle/' + file, import.meta.url), 'utf8');
    for (const statement of sql.split('--> statement-breakpoint').map((part) => part.trim()).filter(Boolean)) await database.prepare(statement).run();
  }
  const courseData = JSON.parse(await readFile(new URL('../data/pharmacokinetics.json', import.meta.url), 'utf8'));
  const templateData = JSON.parse(await readFile(new URL('../data/calculation-templates.json', import.meta.url), 'utf8'));
  const catalogQuestion = courseData.exams.V6.find(q => q.answer);
  const now = Date.now();
  const headers = (user) => ({ cookie: 'oucop_access=' + user });
  const request = (body, user = 'alice') => worker.dispatchFetch('http://localhost/api/guest/import-drill', {
    method: 'POST', headers: { ...(user ? headers(user) : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const catalogRecord = { id: crypto.randomUUID(), course: 'pharmacokinetics', kind: 'catalog', title: 'Quick drill', mode: 'study',
    createdAt: now - 1000, updatedAt: now - 100, deadline: null, submittedAt: now - 100,
    questionIds: [catalogQuestion.id], answers: { [catalogQuestion.id]: catalogQuestion.answer }, flags: [catalogQuestion.id], checked: [catalogQuestion.id], cursor: 0 };
  const payload = { version: 1, records: [catalogRecord] };
  assert.equal((await request(payload, null)).status, 401);
  const imported = await request(payload);
  assert.equal(imported.status, 200, await imported.clone().text());
  const aliceCatalogBody = await imported.json();
  assert.deepEqual(aliceCatalogBody.acknowledgedIds, [catalogRecord.id]);
  const aliceCatalogId = aliceCatalogBody.importedIds?.[catalogRecord.id];
  assert.equal(typeof aliceCatalogId, 'string');
  assert.notEqual(aliceCatalogId, catalogRecord.id);
  const importedAttempt = await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceCatalogId,
    { headers: headers('alice') });
  assert.equal(importedAttempt.status, 200);
  const attempt = await importedAttempt.json();
  assert.equal(attempt.score, 1);
  assert.ok(attempt.feedback[catalogQuestion.id].correct);
  const repeatCatalog = await (await request(payload)).json();
  assert.deepEqual(repeatCatalog.acknowledgedIds, [catalogRecord.id]);
  assert.equal(repeatCatalog.importedIds?.[catalogRecord.id], aliceCatalogId);
  const mutatedCatalog = await (await request({ version: 1, records: [{ ...catalogRecord, answers: {}, updatedAt: now }] })).json();
  assert.deepEqual(mutatedCatalog.acknowledgedIds, []);
  assert.deepEqual(mutatedCatalog.importedIds, {});
  assert.equal((await request({ version: 1, records: [{ ...catalogRecord, id: crypto.randomUUID(), questionIds: ['not-a-catalog-question'] }] })).status, 422);

  const examQuestion = courseData.exams.V1[0];
  const examRecord = {
    id: crypto.randomUUID(), course: 'pharmacokinetics', version: 'V1', mode: 'exam',
    createdAt: now - 1000, updatedAt: now - 100, deadline: now + 60 * 60 * 1000, submittedAt: now - 100,
    answers: { [examQuestion.id]: examQuestion.answer }, flags: [], checked: [], cursor: 0,
  };
  const examRequest = (user = 'alice') => worker.dispatchFetch('http://localhost/api/guest/import', {
    method: 'POST', headers: { ...headers(user), 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 1, records: [examRecord] }),
  });
  const aliceExamRes = await examRequest('alice');
  assert.equal(aliceExamRes.status, 200, await aliceExamRes.clone().text());
  assert.deepEqual((await aliceExamRes.json()).acknowledgedIds, [examRecord.id]);

  const template = templateData.find(({ id, courseId }) => id === 'vancomycin-continuous-auc' && courseId === 'pharmacokinetics');
  const calculationId = 'custom-' + crypto.randomUUID();
  const calculationRecord = { id: crypto.randomUUID(), course: 'pharmacokinetics', kind: 'calculation', title: 'Calculation drill', mode: 'study',
    createdAt: now - 1000, updatedAt: now - 100, deadline: null, submittedAt: now - 100,
    calculations: [{ id: calculationId, templateId: template.id, inputs: { steadyConc: 16 }, objectiveIds: template.objectiveIds }],
    answers: { [calculationId]: { result: 'wrong answer' } }, flags: [], checked: [calculationId], cursor: 0 };
  const calcResponse = await request({ version: 1, records: [calculationRecord] });
  assert.equal(calcResponse.status, 200, await calcResponse.clone().text());
  const aliceCalcBody = await calcResponse.json();
  assert.deepEqual(aliceCalcBody.acknowledgedIds, [calculationRecord.id]);
  const aliceCalcId = aliceCalcBody.importedIds?.[calculationRecord.id];
  assert.equal(typeof aliceCalcId, 'string');
  assert.notEqual(aliceCalcId, calculationRecord.id);
  const calcAttempt = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceCalcId,
    { headers: headers('alice') })).json();
  assert.equal(calcAttempt.score, 0, 'server regrades calculation response from reconstructed template');
  assert.equal(calcAttempt.feedback[calculationId].fieldResults[0].expected, '384.0');
  assert.equal((await request({ version: 1, records: [{ ...calculationRecord, id: crypto.randomUUID(), calculations: [{ ...calculationRecord.calculations[0], inputs: { steadyConc: 16.1 } }] }] })).status, 422);
  const mixed = { ...catalogRecord, id: crypto.randomUUID(), kind: 'review', title: 'Review drill', flags: [],
    answers: { [examQuestion.id]: examQuestion.answer, [catalogQuestion.id]: catalogQuestion.answer, [calculationId]: { result: 'wrong answer' } },
    checked: [examQuestion.id, catalogQuestion.id, calculationId],
    reviewSources: [examRecord.id, catalogRecord.id, calculationRecord.id],
    questionIds: [examQuestion.id, catalogQuestion.id, calculationId] };
  const mixedPayload = { version: 1, records: [mixed] };
  let aliceMixedId;
  for (let pass = 0; pass < 2; pass++) {
    const response = await request(mixedPayload);
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.deepEqual(body.acknowledgedIds, [mixed.id]);
    aliceMixedId = body.importedIds?.[mixed.id];
    assert.equal(typeof aliceMixedId, 'string');
    assert.notEqual(aliceMixedId, mixed.id);
  }
  const mixedResult = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceMixedId,
    { headers: headers('alice') })).json();
  assert.equal(mixedResult.total, 3);
  assert.equal(mixedResult.score, 2);
  assert.equal(mixedResult.feedback[calculationId].fieldResults[0].expected, '384.0');
  assert.equal((await request(mixedPayload, 'bob')).status, 404);
  assert.equal((await request({version: 1, records: [{...mixed, id: crypto.randomUUID(), reviewSources: [calculationRecord.id, catalogRecord.id, examRecord.id]}]})).status, 422);

  const bobExamRes = await examRequest('bob');
  assert.equal(bobExamRes.status, 200, await bobExamRes.clone().text());
  assert.deepEqual((await bobExamRes.json()).acknowledgedIds, [examRecord.id]);
  const otherUser = await request(payload, 'bob');
  assert.equal(otherUser.status, 200, await otherUser.clone().text());
  const bobCatalogBody = await otherUser.json();
  assert.deepEqual(bobCatalogBody.acknowledgedIds, [catalogRecord.id]);
  const bobCatalogId = bobCatalogBody.importedIds?.[catalogRecord.id];
  assert.equal(typeof bobCatalogId, 'string');
  assert.notEqual(bobCatalogId, catalogRecord.id);
  assert.notEqual(bobCatalogId, aliceCatalogId);
  const bobCatalogAttempt = await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + bobCatalogId,
    { headers: headers('bob') });
  assert.equal(bobCatalogAttempt.status, 200);
  assert.equal((await bobCatalogAttempt.json()).score, 1);
  assert.equal((await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceCatalogId,
    { headers: headers('bob') })).status, 404);
  assert.equal((await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + bobCatalogId,
    { headers: headers('alice') })).status, 404);

  const bobCalcRes = await request({ version: 1, records: [calculationRecord] }, 'bob');
  assert.equal(bobCalcRes.status, 200, await bobCalcRes.clone().text());
  const bobCalcBody = await bobCalcRes.json();
  assert.deepEqual(bobCalcBody.acknowledgedIds, [calculationRecord.id]);
  assert.notEqual(bobCalcBody.importedIds?.[calculationRecord.id], aliceCalcId);

  const bobMixedRes = await request(mixedPayload, 'bob');
  assert.equal(bobMixedRes.status, 200, await bobMixedRes.clone().text());
  const bobMixedBody = await bobMixedRes.json();
  assert.deepEqual(bobMixedBody.acknowledgedIds, [mixed.id]);
  const bobMixedId = bobMixedBody.importedIds?.[mixed.id];
  assert.equal(typeof bobMixedId, 'string');
  assert.notEqual(bobMixedId, aliceMixedId);
  const bobMixedResult = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + bobMixedId,
    { headers: headers('bob') })).json();
  assert.equal(bobMixedResult.total, 3);
  assert.equal(bobMixedResult.score, 2);
  assert.equal((await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + aliceMixedId,
    { headers: headers('bob') })).status, 404);
  assert.equal((await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + bobMixedId,
    { headers: headers('alice') })).status, 404);
  console.log('Guest drill import worker: auth, catalog IDs, server reconstruction and regrading, validation, review state and retries passed.');
} finally { await worker.dispose(); }
