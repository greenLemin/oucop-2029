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

  // Guest due-drill parity through import mapping: explicit marker and legacy title.
  const day = 86_400_000;
  const [dueCorrectQuestion, dueWrongQuestion] = courseData.exams.V6.filter((q) => q.answer);
  const wrongChoice = (q) => q.answer === 'A' ? 'B' : 'A';
  const dueUser = 'carol';
  const dueT0 = now - 3 * day, dueT1 = now - 2 * day, dueT2 = now - day;
  const dueSource = {
    id: crypto.randomUUID(), course: 'pharmacokinetics', kind: 'catalog', title: 'Quick drill', mode: 'study',
    createdAt: dueT0 - 1000, updatedAt: dueT0, deadline: null, submittedAt: dueT0,
    questionIds: [dueCorrectQuestion.id, dueWrongQuestion.id],
    answers: { [dueCorrectQuestion.id]: dueCorrectQuestion.answer, [dueWrongQuestion.id]: dueWrongQuestion.answer },
    flags: [dueCorrectQuestion.id], checked: [dueCorrectQuestion.id, dueWrongQuestion.id], cursor: 0,
  };
  const dueSourceResponse = await request({ version: 1, records: [dueSource] }, dueUser);
  assert.equal(dueSourceResponse.status, 200, await dueSourceResponse.clone().text());
  const dueCorrectRecord = {
    id: crypto.randomUUID(), course: 'pharmacokinetics', kind: 'review', title: 'Review drill', dueDrill: true, mode: 'study',
    createdAt: dueT1 - 1000, updatedAt: dueT1, deadline: null, submittedAt: dueT1,
    questionIds: [dueCorrectQuestion.id], reviewSources: [dueSource.id],
    answers: { [dueCorrectQuestion.id]: dueCorrectQuestion.answer }, flags: [], checked: [dueCorrectQuestion.id], cursor: 0,
  };
  const dueCorrectResponse = await request({ version: 1, records: [dueCorrectRecord] }, dueUser);
  assert.equal(dueCorrectResponse.status, 200, await dueCorrectResponse.clone().text());
  const reviewRow = (qid) => database.prepare(`SELECT missed, flagged, due_at, due_from_flag, streak
    FROM finals_review_state WHERE user_id=? AND course=? AND question_id=?`).bind(dueUser, 'pharmacokinetics', qid).first();
  const dueCorrectRow = await reviewRow(dueCorrectQuestion.id);
  assert.equal(dueCorrectRow.missed, 0);
  assert.equal(dueCorrectRow.flagged, 1);
  assert.equal(dueCorrectRow.due_at, dueT1 + 3 * day, 'correct flag-only due drill import advances +3d');
  assert.equal(dueCorrectRow.due_from_flag, 0);
  assert.equal(dueCorrectRow.streak, 1);
  const dueWrongRecord = {
    id: crypto.randomUUID(), course: 'pharmacokinetics', kind: 'review', title: 'Due review drill', mode: 'study',
    createdAt: dueT2 - 1000, updatedAt: dueT2, deadline: null, submittedAt: dueT2,
    questionIds: [dueWrongQuestion.id], reviewSources: [dueSource.id],
    answers: { [dueWrongQuestion.id]: wrongChoice(dueWrongQuestion) }, flags: [], checked: [dueWrongQuestion.id], cursor: 0,
  };
  const dueWrongResponse = await request({ version: 1, records: [dueWrongRecord] }, dueUser);
  assert.equal(dueWrongResponse.status, 200, await dueWrongResponse.clone().text());
  const dueWrongRow = await reviewRow(dueWrongQuestion.id);
  assert.equal(dueWrongRow.missed, 1);
  assert.equal(dueWrongRow.due_at, dueT2 + day, 'wrong due drill import schedules +1d');
  assert.equal(dueWrongRow.streak, 0);

  console.log('Guest drill import worker: auth, catalog IDs, server reconstruction and regrading, validation, review state and retries passed.');
} finally { await worker.dispose(); }
