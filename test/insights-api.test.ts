import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { type Digest, storeDigest } from '../src/digest-model.ts';
import { insightsJson } from '../src/insights-api.ts';

const NOW = Date.parse('2026-11-26T12:00:00Z');
const app = (name: string) => ({ name, url: `https://${name.toLowerCase()}.vexto.app`, category: 'Test', description: 'Test app' });
const apps = [{ ...app('A'), repo: 'a-repo' }, app('B')];

const issue = { rule: 1 as const, app: 'B', metric: 'uptime', value: 97, size: 3, text: 'B was down for 3 hours.' };
const digest: Digest = {
  week: '2026-11-16', label: '16–22 Nov', verdict: 'A mixed week', issues_count: 1, uptime: 99.5, outages: 1, errors: 0,
  revisit: null, focus: issue, also: [], quick_win: null, changes: [], attention: [issue], trend: [],
};

test('insightsJson returns one row per app and the steps for each', () => {
  const out = insightsJson(openDb(':memory:'), apps, NOW);
  assert.equal(out.rows.length, apps.length);
  assert.deepEqual(out.steps.map((s) => s.app), ['A', 'B']);
  assert.equal(typeof out.steps[0].step, 'string');
  assert.equal(out.generated_at, NOW);
});

test('insightsJson has a null focus and week when no digest is stored', () => {
  const out = insightsJson(openDb(':memory:'), apps, NOW);
  assert.equal(out.focus, null);
  assert.equal(out.week, null);
});

test('insightsJson uses the newest stored digest for focus', () => {
  const db = openDb(':memory:');
  storeDigest(db, { ...digest, week: '2026-11-09', focus: null, attention: [] }, NOW);
  storeDigest(db, digest, NOW);
  const out = insightsJson(db, apps, NOW);
  assert.equal(out.week, '2026-11-16');
  assert.equal(out.focus?.app, 'B');
  assert.equal(out.steps.find((s) => s.app === 'B')?.focus, true);
});

test('insightsJson leaves out experiments and offered', () => {
  const out = insightsJson(openDb(':memory:'), apps, NOW);
  assert.ok(!('experiments' in out) && !('offered' in out));
});

test('insightsJson gives each row its repo, or null when none is linked', () => {
  const out = insightsJson(openDb(':memory:'), apps, NOW);
  assert.deepEqual(out.rows.map((r) => r.repo), ['a-repo', null]);
});
