import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.ts';
import { decide, offeredMetrics, windowValue, windows, type Side } from '../src/experiments.ts';

const DAY = 86_400_000;
const app = (name: string, over = {}) => ({ name, url: `https://${name.toLowerCase()}.vexto.app`, category: 'Test', description: 'x', ...over });
const plain = (s: Side) => ({ value: s.value, n: s.n });
const day = (base: string, plus: number) => new Date(Date.parse(`${base}T00:00:00Z`) + plus * DAY).toISOString().slice(0, 10);
const rollup = (db: DatabaseSync, a: string, d: string, checks: number, ok: number, ms: number | null) =>
  db.prepare('INSERT INTO daily_rollups (app, day, checks, ok_checks, avg_ms) VALUES (?, ?, ?, ?, ?)').run(a, d, checks, ok, ms);

test('windows leave out the change day', () => {
  assert.deepEqual(windows('2026-12-10'), { before: ['2026-11-12', '2026-12-09'], after: ['2026-12-11', '2027-01-07'] });
});

test('response is a check-weighted mean in seconds, skipping days where every check failed', () => {
  const db = openDb(':memory:');
  rollup(db, 'Kata', '2026-11-01', 100, 100, 1000);
  rollup(db, 'Kata', '2026-11-02', 300, 300, 2000);
  rollup(db, 'Kata', '2026-11-03', 50, 0, null);
  assert.deepEqual(plain(windowValue(db, 'Kata', 'response', '2026-11-01', '2026-11-30')), { value: 1.75, n: 2 });
});

test('uptime counts all checked days', () => {
  const db = openDb(':memory:');
  rollup(db, 'Kata', '2026-11-01', 100, 99, 500);
  rollup(db, 'Kata', '2026-11-02', 100, 100, null);
  assert.deepEqual(plain(windowValue(db, 'Kata', 'uptime', '2026-11-01', '2026-11-30')), { value: 99.5, n: 2 });
});

test('PageSpeed averages successful runs only', () => {
  const db = openDb(':memory:');
  const run = db.prepare('INSERT INTO pagespeed (app, ts, performance, error) VALUES (?, ?, ?, ?)');
  run.run('Kata', Date.parse('2026-11-02T04:30:00Z'), 60, null);
  run.run('Kata', Date.parse('2026-11-09T04:30:00Z'), 80, null);
  run.run('Kata', Date.parse('2026-11-16T04:30:00Z'), null, 'HTTP 500');
  run.run('Kata', Date.parse('2026-12-01T00:00:00Z'), 10, null); // the day after the window
  assert.deepEqual(plain(windowValue(db, 'Kata', 'performance', '2026-11-01', '2026-11-30')), { value: 70, n: 2 });
});

test('errors and visits are weekly rates', () => {
  const db = openDb(':memory:');
  const err = db.prepare('INSERT INTO sentry_daily (app, day, errors) VALUES (?, ?, ?)');
  for (let i = 0; i < 14; i++) err.run('Kata', day('2026-11-01', i), 2);
  assert.deepEqual(plain(windowValue(db, 'Kata', 'errors', '2026-11-01', '2026-11-30')), { value: 14, n: 14 });

  const vis = db.prepare('INSERT INTO visits_daily (app, day, visits) VALUES (?, ?, ?)');
  db.prepare("INSERT INTO job_runs (source, ok_at, error) VALUES ('lighthouse', ?, NULL)").run(Date.parse('2026-11-30T17:30:00Z'));
  vis.run('Kata', '2026-11-04', 7); // first row ever: counted days are 4–10 Nov
  vis.run('Kata', '2026-11-06', 7);
  assert.deepEqual(plain(windowValue(db, 'Kata', 'visits', '2026-11-01', '2026-11-10')), { value: 14, n: 7 });
  assert.deepEqual(plain(windowValue(db, 'Kata', 'visits', '2026-10-01', '2026-10-31')), { value: null, n: 0 });
});

test('offered metrics', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO sentry_daily (app, day, errors) VALUES ('Kata', '2026-11-01', 0)").run();
  const luna = offeredMetrics(db, app('Luna', { requests: true }));
  assert.ok(!luna.includes('visits'));
  assert.ok(!luna.includes('errors'));
  assert.ok(luna.includes('response'));
  assert.ok(offeredMetrics(db, app('Kata')).includes('errors'));
  assert.ok(offeredMetrics(db, app('Kata')).includes('visits'));
});

const s = (value: number, n = 28): Side => ({ value, n });

test('decide needs 14 days or 2 PageSpeed runs', () => {
  assert.equal(decide('response', s(2, 13), s(1)), 'not_enough_before');
  assert.equal(decide('response', s(2, 14), s(1, 3)), 'not_enough_after');
  assert.equal(decide('performance', s(70, 2), s(90, 2)), 'worked');
  assert.equal(decide('performance', s(70, 1), s(90, 4)), 'not_enough_before');
});

test('response 20%', () => {
  assert.equal(decide('response', s(2.0), s(1.6)), 'worked');
  assert.equal(decide('response', s(2.0), s(1.7)), 'no_change');
  assert.equal(decide('response', s(2.0), s(2.4)), 'worse');
});

test('uptime 0.5 points', () => {
  assert.equal(decide('uptime', s(99.0), s(99.5)), 'worked');
  assert.equal(decide('uptime', s(99.0), s(99.4)), 'no_change');
  assert.equal(decide('uptime', s(99.5), s(99.0)), 'worse');
});

test('pagespeed 10 points', () => {
  assert.equal(decide('accessibility', s(70, 4), s(80, 4)), 'worked');
  assert.equal(decide('accessibility', s(70, 4), s(79, 4)), 'no_change');
  assert.equal(decide('accessibility', s(80, 4), s(70, 4)), 'worse');
});

test('errors need 30% and 5 over 4 weeks', () => {
  assert.equal(decide('errors', s(10), s(6)), 'worked');
  assert.equal(decide('errors', s(2), s(1)), 'no_change');
  assert.equal(decide('errors', s(0), s(2)), 'worse');
});

test('visits need 20% and 10 over 4 weeks', () => {
  assert.equal(decide('visits', s(10), s(13)), 'worked');
  assert.equal(decide('visits', s(100), s(110)), 'no_change');
  assert.equal(decide('visits', s(0), s(3)), 'worked');
});

// ---- Task 2: locking ----
const { decideDue } = await import('../src/experiments.ts');
const { recordRun } = await import('../src/usage.ts');
const D = '2026-12-10';
const at = (plus: number) => Date.parse(`${addDaysT(D, plus)}T05:00:00Z`);
function addDaysT(d: string, n: number) { return day(d, n); }
function withExperiment(metric: string, afterDays = 28) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO experiments (app, change, expect, metric, changed_on, created_at) VALUES ('Kata', 'Moved', 'Faster', ?, ?, 0)").run(metric, D);
  for (let i = -28; i <= afterDays; i++) {
    if (i === 0) continue;
    rollup(db, 'Kata', day(D, i), 288, 288, i < 0 ? 2000 : 500);
    db.prepare('INSERT INTO visits_daily (app, day, visits) VALUES (?, ?, ?)').run('Kata', day(D, i), i < 0 ? 1 : 3);
  }
  return db;
}
const row = (db: DatabaseSync) => ({ ...db.prepare('SELECT * FROM experiments').get() });

test('not decided before day 29', () => {
  const db = withExperiment('response');
  assert.equal(decideDue(db, at(28)), 0);
  assert.equal(row(db).verdict, null);
  assert.equal(decideDue(db, at(29)), 1);
  const r = row(db);
  assert.equal(r.verdict, 'worked');
  assert.equal(r.before_value, 2);
  assert.equal(r.after_value, 0.5);
  assert.equal(r.before_n, 28);
  assert.equal(r.after_n, 28);
  assert.equal(r.decided_at, at(29));
});

test('a locked verdict never changes', () => {
  const db = withExperiment('response');
  decideDue(db, at(29));
  const locked = row(db);
  db.prepare('UPDATE daily_rollups SET avg_ms = 9000').run();
  assert.equal(decideDue(db, at(30)), 0);
  assert.deepEqual(row(db), locked);
});

test('visits waits while Cloudflare failed today', () => {
  const db = withExperiment('visits');
  recordRun(db, 'lighthouse', at(29), 'HTTP 500');
  assert.equal(decideDue(db, at(29)), 0);
  recordRun(db, 'lighthouse', at(29), null);
  assert.equal(decideDue(db, at(29)), 1);
  assert.equal(row(db).verdict, 'worked');
});

test('a short after side waits, then locks after 7 days', () => {
  const db = withExperiment('response', 10);
  assert.equal(decideDue(db, at(29)), 0);
  assert.equal(decideDue(db, at(35)), 0);
  assert.equal(decideDue(db, at(36)), 1);
  assert.equal(row(db).verdict, 'not_enough_after');
});

// ---- Task 4: listing ----
const { listExperiments } = await import('../src/experiments.ts');

test('listExperiments shows stored values for decided and live values for measuring', () => {
  const db = withExperiment('response');
  db.prepare("INSERT INTO experiments (app, change, expect, metric, changed_on, created_at) VALUES ('Kata', 'Later', 'x', 'uptime', ?, 0)").run(day(D, 20));
  decideDue(db, at(29)); // locks the first one only (the second is due on D+49)
  db.prepare('UPDATE daily_rollups SET avg_ms = 9000').run(); // must not change the locked numbers
  const [later, first] = listExperiments(db, at(30));
  assert.equal(first.verdict, 'worked');
  assert.deepEqual(first.before, { value: 2, n: 28 });
  assert.deepEqual(first.after, { value: 0.5, n: 28 });
  assert.equal(first.verdict_on, day(D, 29));
  assert.equal(later.verdict, null);
  assert.equal(later.change, 'Later');
  assert.equal(later.after.n, 8); // D+21 … D+28: the after side so far stops at yesterday
  assert.equal(later.verdict_on, day(D, 49));
});

test('visits only count days Cloudflare has read', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO visits_daily (app, day, visits) VALUES ('Kata', '2026-11-01', 7)").run();
  assert.equal(windowValue(db, 'Kata', 'visits', '2026-11-01', '2026-11-10').n, 0); // never read
  db.prepare("INSERT INTO job_runs (source, ok_at, error) VALUES ('lighthouse', ?, 'HTTP 500')").run(Date.parse('2026-11-06T17:30:00Z'));
  // Last good read on 6 Nov covers up to 5 Nov; a later failure keeps that.
  const v = windowValue(db, 'Kata', 'visits', '2026-11-01', '2026-11-10');
  assert.equal(v.n, 5);
  assert.equal(Math.round(v.value! * 100) / 100, 9.8);
});
