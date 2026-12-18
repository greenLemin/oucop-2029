import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const server = new URL('../dist/server/', import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== 'index.js' && /\.[cm]?js$/.test(file));
const supabaseOrigin = 'http://supabase.test';
let database;
async function handleSupabase(request) {
  const url = new URL(request.url);
  if (url.pathname === '/auth/v1/user') {
    const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '').trim();
    if (!token) return Response.json({ message: 'Unauthorized' }, { status: 401 });
    return Response.json({ id: token, email: `${token}@sites.test`, email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: {} });
  }
  if (url.pathname === '/rest/v1/rpc/study_batch') {
    const { statements } = await request.json();
    const out = [];
    for (const { query, args = [] } of statements) {
      const bound = [];
      const sql = query
        .replace(/\bGREATEST\(/gi, 'MAX(')
        .replace(/\bLEAST\(/gi, 'MIN(')
        .replace(/\(\$1->>(\d+)\)(?:::bigint)?|\(\$1->(\d+)\)/g, (_, a, b) => {
          const value = args[Number(a ?? b)];
          bound.push(Array.isArray(value) ? new Uint8Array(value) : value);
          return '?';
        })
        .replace(/jsonb_array_elements_text\(([^)]+)::jsonb\)/gi, 'json_each($1)');
      const res = await database.prepare(sql).bind(...bound).all();
      out.push({ results: res.results ?? [], meta: { changes: res.meta?.changes ?? 0 }, success: true });
    }
    return Response.json(out);
  }
  return new Response('Not found', { status: 404 });
}
const worker = new Miniflare({ modules: ['index.js', ...chunks].map((file) => ({ type: 'ESModule', path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server), compatibilityDate: '2026-05-15', compatibilityFlags: ['nodejs_compat'],
  d1Databases: { DB: 'guest-drill-fixture' }, r2Buckets: ['COURSE_PDFS'],
  bindings: { SUPABASE_URL: supabaseOrigin, SUPABASE_SECRET_KEY: 'fixture-supabase-key' },
  async outboundService(request) {
    if (request.url.startsWith(supabaseOrigin)) return handleSupabase(request);
    return new Response('Unexpected outbound request', { status: 500 });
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
  const headers = (user) => ({ Cookie: `oucop_access=${user}` });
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
  assert.deepEqual((await imported.json()).acknowledgedIds, [catalogRecord.id]);
  const importedAttempt = await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + catalogRecord.id,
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
  const calcResponse = await request({ version: 1, records: [calculationRecord] });
  assert.equal(calcResponse.status, 200, await calcResponse.clone().text());
  assert.deepEqual((await calcResponse.json()).acknowledgedIds, [calculationRecord.id]);
  const calcAttempt = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + calculationRecord.id,
    { headers: headers('alice') })).json();
  assert.equal(calcAttempt.score, 0, 'server regrades calculation response from reconstructed template');
  assert.equal(calcAttempt.feedback[calculationId].fieldResults[0].expected, '384.0');
  assert.equal((await request({ version: 1, records: [{ ...calculationRecord, id: crypto.randomUUID(), calculations: [{ ...calculationRecord.calculations[0], inputs: { steadyConc: 16.1 } }] }] })).status, 422);
  const mixed = { ...catalogRecord, id: crypto.randomUUID(), kind: 'review', title: 'Review drill', flags: [],
    reviewSources: [catalogRecord.id, calculationRecord.id], questionIds: [catalogQuestion.id, calculationId] };
  const mixedPayload = { version: 1, records: [mixed] };
  for (let pass = 0; pass < 2; pass++) {
    const response = await request(mixedPayload);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).acknowledgedIds, [mixed.id]);
  }
  const mixedResult = await (await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + mixed.id,
    { headers: headers('alice') })).json();
  assert.equal(mixedResult.total, 2);
  assert.equal(mixedResult.score, 1);
  assert.equal(mixedResult.feedback[calculationId].fieldResults[0].expected, '384.0');
  assert.equal((await request(mixedPayload, 'bob')).status, 404);
  assert.equal((await request({version: 1, records: [{...mixed, id: crypto.randomUUID(), reviewSources: [calculationRecord.id, catalogRecord.id]}]})).status, 422);
  const otherUser = await request(payload, 'bob');
  assert.deepEqual((await otherUser.json()).acknowledgedIds, []);
  assert.equal((await worker.dispatchFetch('http://localhost/api/finals/pharmacokinetics?view=attempt&id=' + catalogRecord.id,
    { headers: headers('bob') })).status, 404);
  console.log('Guest drill import worker: auth, catalog IDs, server reconstruction and regrading, validation, review state and retries passed.');
} finally { await worker.dispose(); }
