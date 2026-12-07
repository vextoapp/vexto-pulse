import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { getUsage, recordRun, storeCommit, storeRequests, storeVisits, usageCall } from '../src/usage.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-29T12:00:00Z');
const day = (offset: number) => new Date(NOW - offset * DAY).toISOString().slice(0, 10);
const app = (name: string, url = `https://${name.toLowerCase()}.vexto.app`, repo?: string) => ({ name, url, category: 'Test', description: 'Test app', ...(repo ? { repo } : {}) });

function setup(fresh = true) {
  const db = openDb(':memory:');
  const ins = db.prepare('INSERT INTO visits_daily (app, day, visits) VALUES (?, ?, ?)');
  const seed = (name: string, offsets: number[], visits = 1) => offsets.forEach((o) => ins.run(name, day(o), visits));
  if (fresh) recordRun(db, 'lighthouse', NOW, null);
  return { db, seed };
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('usageCall boundaries', () => {
  assert.equal(usageCall(200, null, NOW), 'grow');
  assert.equal(usageCall(199, NOW - 91 * DAY, NOW), 'keep');
  assert.equal(usageCall(50, NOW - 91 * DAY, NOW), 'keep');
  assert.equal(usageCall(49, NOW - 91 * DAY, NOW), 'retire');
  assert.equal(usageCall(10, NOW - 90 * DAY, NOW), null);
  assert.equal(usageCall(10, null, NOW), null);
});

test('visits28 sums the 28 full days ending yesterday', () => {
  const { db, seed } = setup();
  seed('A', [0], 100);
  seed('A', [1, 28, 29]);
  assert.equal(getUsage(db, [app('A')], NOW).apps[0].visits28, 2);
});

test('an app first seen 27 days ago is collecting, 28 days ago is ready', () => {
  const { db, seed } = setup();
  seed('A', [27, 1]);
  seed('B', [28, 1]);
  const [a, b] = getUsage(db, [app('A'), app('B')], NOW).apps;
  assert.equal(a.state, 'collecting');
  assert.equal(a.call, null);
  assert.equal(b.state, 'ready');
});

test('an app with no rows in 14 days is stopped and gets no call', () => {
  const { db, seed } = setup();
  seed('A', [40, 15], 300);
  const [a] = getUsage(db, [app('A')], NOW).apps;
  assert.equal(a.state, 'stopped');
  assert.equal(a.call, null);
});

test('a ready app gets its call, and apps with no rows are none', () => {
  const { db, seed } = setup();
  seed('A', range(1, 28), 10);
  seed('B', range(1, 30), 1);
  storeCommit(db, 'B', { committed_at: NOW - 100 * DAY, error: null }, NOW);
  const u = getUsage(db, [app('A'), app('B', undefined, 'b'), app('C')], NOW);
  assert.deepEqual(u.apps.map((x) => [x.app, x.state, x.call]), [['A', 'ready', 'grow'], ['B', 'ready', 'retire'], ['C', 'none', null]]);
  assert.equal(u.apps[1].committed_at, NOW - 100 * DAY);
  assert.deepEqual([u.total, u.reporting, u.ready, u.paused], [3, 2, 2, null]);
});

test('stale or missing Cloudflare run pauses every call', () => {
  const none = setup(false);
  none.seed('A', range(1, 28), 10);
  const u = getUsage(none.db, [app('A')], NOW);
  assert.deepEqual(u.paused, { ok_at: null, error: null });
  assert.equal(u.apps[0].call, null);

  const old = setup(false);
  old.seed('A', range(1, 28), 10);
  recordRun(old.db, 'lighthouse', NOW - 4 * DAY, null);
  recordRun(old.db, 'lighthouse', NOW, 'HTTP 403');
  const v = getUsage(old.db, [app('A')], NOW);
  assert.deepEqual(v.paused, { ok_at: NOW - 4 * DAY, error: 'HTTP 403' });
  assert.equal(v.apps[0].call, null);
});

test('storeVisits replaces the window with what Lighthouse sent and counts matched apps', () => {
  const { db } = setup();
  const ins = db.prepare('INSERT INTO visits_daily (app, day, visits) VALUES (?, ?, ?)');
  ins.run('Kata', day(2), 40); // an old Cloudflare estimate inside the window: replaced
  ins.run('B', day(3), 10); // inside the window, nothing from Lighthouse: removed
  ins.run('Kata', day(40), 30); // before the window: kept
  const n = storeVisits(db, [app('Kata'), app('B')], new Map([['Kata', [{ day: day(1), visits: 4 }]], ['Other', [{ day: day(1), visits: 9 }]]]), day(28), day(1));
  assert.equal(n, 1);
  assert.deepEqual(db.prepare('SELECT app, day, visits FROM visits_daily ORDER BY day').all().map((r) => ({ ...r })), [
    { app: 'Kata', day: day(40), visits: 30 },
    { app: 'Kata', day: day(1), visits: 4 },
  ]);
});

test('storeCommit keeps the previous date on error', () => {
  const { db } = setup();
  storeCommit(db, 'A', { committed_at: NOW - 10 * DAY, error: null }, NOW - DAY);
  storeCommit(db, 'A', { committed_at: null, error: 'HTTP 404' }, NOW);
  assert.deepEqual({ ...db.prepare('SELECT committed_at, checked_at, error FROM last_commit WHERE app = ?').get('A') }, {
    committed_at: NOW - 10 * DAY, checked_at: NOW, error: 'HTTP 404',
  });
});

test('getUsage ignores apps not in apps.json', () => {
  const { db, seed } = setup();
  seed('Gone', range(1, 30), 50);
  const u = getUsage(db, [app('A')], NOW);
  assert.deepEqual(u.apps.map((x) => x.app), ['A']);
  assert.equal(u.reporting, 0);
});

test('a page viewed 20 hours after the run sums the same 28 stored days', () => {
  const { db, seed } = setup();
  seed('A', range(1, 28));
  const [a] = getUsage(db, [app('A')], NOW + 20 * 3_600_000).apps;
  assert.equal(a.visits28, 28);
  assert.equal(a.state, 'ready');
});

test('a commit date GitHub can no longer read is unknown, so only Grow can fire', () => {
  const { db, seed } = setup();
  seed('A', range(1, 30));
  seed('B', range(1, 30));
  storeCommit(db, 'A', { committed_at: NOW - 100 * DAY, error: null }, NOW - DAY);
  storeCommit(db, 'A', { committed_at: null, error: 'HTTP 401' }, NOW);
  storeCommit(db, 'B', { committed_at: NOW - 100 * DAY, error: null }, NOW - 5 * DAY);
  const [a, b] = getUsage(db, [app('A', undefined, 'a'), app('B', undefined, 'b')], NOW).apps;
  assert.deepEqual([a.call, a.committed_at, a.commit_note], [null, null, 'GitHub couldn’t be read (HTTP 401)']);
  assert.deepEqual([b.call, b.committed_at, b.commit_note], [null, null, 'GitHub not read for 5 days']);
});

test('an app without a repo ignores an old commit row', () => {
  const { db, seed } = setup();
  seed('A', range(1, 30));
  storeCommit(db, 'A', { committed_at: NOW - 100 * DAY, error: null }, NOW);
  const [a] = getUsage(db, [app('A')], NOW).apps;
  assert.deepEqual([a.call, a.committed_at, a.commit_note], [null, null, 'no repo linked']);
});

test('an empty repo says no commits yet', () => {
  const { db, seed } = setup();
  seed('A', range(1, 30));
  storeCommit(db, 'A', { committed_at: null, error: null }, NOW);
  assert.equal(getUsage(db, [app('A', undefined, 'a')], NOW).apps[0].commit_note, 'no commits yet');
});

test('request-count apps sit outside the visit counts and report their 28-day requests', () => {
  const { db, seed } = setup();
  seed('A', range(1, 30));
  storeRequests(db, 'Luna', [{ day: day(0), requests: 999 }, { day: day(1), requests: 2233 }, { day: day(28), requests: 24 }, { day: day(29), requests: 5 }]);
  storeRequests(db, 'Luna', [{ day: day(1), requests: 2240 }]);
  const luna = { ...app('Luna'), requests: true as const };
  const u = getUsage(db, [app('A'), luna], NOW);
  assert.deepEqual(u.apps.map((a) => a.app), ['A']);
  assert.equal(u.total, 1);
  assert.deepEqual(u.requests, [{ app: 'Luna', requests28: 2264, since: null }]);
});

test('a request-count app with under 4 weeks of rows says since when', () => {
  const { db } = setup();
  storeRequests(db, 'Luna', [{ day: day(2), requests: 2167 }, { day: day(1), requests: 2233 }]);
  assert.deepEqual(getUsage(db, [{ ...app('Luna'), requests: true as const }], NOW).requests, [{ app: 'Luna', requests28: 4400, since: day(2) }]);
});

test('a request-count app with no rows yet is left out of requests', () => {
  const { db } = setup();
  assert.deepEqual(getUsage(db, [{ ...app('Luna'), requests: true as const }], NOW).requests, []);
});
