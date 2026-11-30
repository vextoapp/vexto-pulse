import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { openDb } from '../src/db.ts';
import { handleInsightsPost } from '../src/insights-post.ts';

const ORIGIN = 'https://status.vexto.app';
const NOW = Date.parse('2026-12-10T05:00:00Z');
const apps = [
  { name: 'Kata', url: 'https://kata.vexto.app', category: 'Test', description: 'x' },
  { name: 'Luna', url: 'https://luna.vexto.app', category: 'Test', description: 'x', requests: true as const },
];

function setup() {
  const db = openDb(':memory:');
  const id = Number(db.prepare("INSERT INTO incidents (app, started_at) VALUES ('Kata', 1)").run().lastInsertRowid);
  const note = () => db.prepare('SELECT note FROM incidents WHERE id = ?').get(id)!.note;
  const experiments = () => db.prepare('SELECT * FROM experiments').all().map((r) => ({ ...r }));
  return { db, id, note, experiments };
}
function req(body: string, headers: Record<string, string> = {}): IncomingMessage {
  const r = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  r.headers = { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...headers };
  return r;
}
const form = (fields: Record<string, string | number>) => new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)])).toString();
const post = (db: ReturnType<typeof openDb>, body: string, headers = {}, now = NOW) => handleInsightsPost(req(body, headers), db, apps, ORIGIN, now);
const add = (over: Record<string, string> = {}) =>
  form({ form: 'experiment-add', app: 'Kata', metric: 'response', change: 'Moved to Railway', expect: 'Faster pages', changed_on: '2026-12-10', ...over });

// ---- Notes (moved from v4's handleNotePost) ----
test('foreign or missing origin is rejected', async () => {
  const { db, id, note } = setup();
  assert.equal((await post(db, form({ form: 'note', id, note: 'x' }), { origin: 'https://evil.example' })).status, 403);
  const noOrigin = req(form({ form: 'note', id, note: 'x' }));
  delete noOrigin.headers.origin;
  assert.equal((await handleInsightsPost(noOrigin, db, apps, ORIGIN, NOW)).status, 403);
  assert.equal(note(), null);
});

test('bad requests are refused', async () => {
  const { db, id, note } = setup();
  assert.equal((await post(db, form({ form: 'note', id, note: 'x' }), { 'content-type': 'text/plain' })).status, 400);
  assert.equal((await post(db, form({ form: 'note', id, note: 'x'.repeat(3000) }))).status, 413);
  assert.equal((await post(db, form({ form: 'note', id, note: 'x'.repeat(201) }))).status, 400);
  assert.equal((await post(db, form({ form: 'note', id: '1 OR 1', note: 'x' }))).status, 400);
  assert.equal((await post(db, form({ form: 'note', id: 999, note: 'x' }))).status, 404);
  assert.equal(note(), null);
});

test('valid note saves and redirects', async () => {
  const { db, id, note } = setup();
  assert.deepEqual(await post(db, form({ form: 'note', id, note: ' Railway restart. ' })), { status: 303, location: `/insights#outage-${id}` });
  assert.equal(note(), 'Railway restart.');
});

test('missing or unknown form is 400', async () => {
  const { db, id } = setup();
  assert.equal((await post(db, form({ id, note: 'x' }))).status, 400);
  assert.equal((await post(db, form({ form: 'drop', id }))).status, 400);
});

// ---- Experiments ----
test('adding an experiment saves it and redirects', async () => {
  const { db, experiments } = setup();
  const r = await post(db, add({ change: '  Moved\nto Railway ' }));
  const [e] = experiments();
  assert.deepEqual(r, { status: 303, location: `/insights#experiment-${e.id}` });
  assert.equal(e.change, 'Moved to Railway');
  assert.equal(e.metric, 'response');
  assert.equal(e.changed_on, '2026-12-10');
  assert.equal(e.created_at, NOW);
  assert.equal(e.verdict, null);
});

test('metric not offered for the app is rejected', async () => {
  const { db, experiments } = setup();
  assert.equal((await post(db, add({ app: 'Luna', metric: 'visits' }))).status, 400);
  assert.equal((await post(db, add({ metric: 'errors' }))).status, 400); // Kata has no Sentry rows
  assert.equal((await post(db, add({ metric: 'bogus' }))).status, 400);
  assert.equal((await post(db, add({ app: 'Nope' }))).status, 404);
  assert.equal(experiments().length, 0);
});

test('change day rules', async () => {
  const { db } = setup();
  assert.equal((await post(db, add({ changed_on: '2026-12-02' }))).status, 400); // 8 days back
  assert.equal((await post(db, add({ changed_on: '2026-12-03' }))).status, 303); // 7 days back
  assert.equal((await post(db, add({ changed_on: '2026-02-30' }))).status, 400);
  assert.equal((await post(db, add({ changed_on: '10/12/2026' }))).status, 400);
  assert.equal((await post(db, add({ changed_on: '2026-12-12' }))).status, 400); // two days ahead
  assert.equal((await post(db, add({ changed_on: '2026-12-11' }))).status, 400); // tomorrow in Sydney (16:00 on 10 Dec)
});

test('today in Sydney is accepted when UTC is a day behind', async () => {
  const { db } = setup();
  const sydneyMorning = Date.parse('2026-12-01T20:00:00Z'); // 07:00 on 2 Dec in Sydney
  assert.equal((await post(db, add({ changed_on: '2026-12-02' }), {}, sydneyMorning)).status, 303);
});

test('deleting a measuring experiment works; deleting a decided experiment is refused', async () => {
  const { db, experiments } = setup();
  await post(db, add());
  const id = experiments()[0].id as number;
  assert.deepEqual(await post(db, form({ form: 'experiment-delete', id })), { status: 303, location: '/insights#experiments' });
  assert.equal(experiments().length, 0);

  await post(db, add());
  const decided = experiments()[0].id as number;
  db.prepare("UPDATE experiments SET verdict = 'worked' WHERE id = ?").run(decided);
  assert.equal((await post(db, form({ form: 'experiment-delete', id: decided }))).status, 404);
  assert.equal(experiments().length, 1);
});

test('text limits', async () => {
  const { db, experiments } = setup();
  assert.equal((await post(db, add({ change: 'x'.repeat(121) }))).status, 400);
  assert.equal((await post(db, add({ expect: 'x'.repeat(201) }))).status, 400);
  assert.equal((await post(db, add({ expect: '   ' }))).status, 400);
  assert.equal(experiments().length, 0);
});
