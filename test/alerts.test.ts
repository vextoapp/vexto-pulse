process.env.TZ = 'Australia/Sydney';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
const { openDb } = await import('../src/db.ts');
import type { AlertRow } from '../src/alerts.ts';
const { pendingAlerts, alertEmail, sendAlerts } = await import('../src/alerts.ts');
const { longDuration } = await import('../src/render.ts');

const app = (name: string) => ({ name, url: `https://${name.toLowerCase()}.vexto.app`, category: 'Test', description: 'x' });
const apps = [app('Kata'), app('Cashew')];
const START = Date.parse('2026-11-30T03:10:00Z'); // 2:10 pm Sydney
const NOW = START + 30 * 60_000;
const URL = 'https://status.vexto.app/insights';

function incident(db: DatabaseSync, a: string, opts: { ended?: number; openAlert?: number; closeAlert?: number } = {}): number {
  const r = db
    .prepare('INSERT INTO incidents (app, started_at, ended_at, duration_s, open_alert_at, close_alert_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(a, START, opts.ended ?? null, opts.ended ? Math.round((opts.ended - START) / 1000) : null, opts.openAlert ?? null, opts.closeAlert ?? null);
  return Number(r.lastInsertRowid);
}
const check = (db: DatabaseSync, a: string, ts: number, error: string | null) =>
  db.prepare('INSERT INTO checks (app, ts, ok, error) VALUES (?, ?, ?, ?)').run(a, ts, error ? 0 : 1, error);
const alertCols = (db: DatabaseSync, id: number) =>
  ({ ...db.prepare('SELECT open_alert_at AS o, close_alert_at AS c FROM incidents WHERE id = ?').get(id) }) as { o: number | null; c: number | null };

const row = (over: Partial<AlertRow> = {}): AlertRow => ({
  id: 7, app: 'Kata', url: 'https://kata.vexto.app', started_at: START, ended_at: null, duration_s: null, error: 'HTTP 502', ...over,
});

async function stub(status: number) {
  const bodies: Record<string, unknown>[] = [];
  const headers: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => { bodies.push(JSON.parse(b)); headers.push(req.headers); res.statusCode = status; res.end('{"id":"x"}'); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, bodies, headers, close: () => { server.closeAllConnections(); server.close(); } };
}
const env = (base: string) => ({ RESEND_API_KEY: 'k', DIGEST_TO: 'me@example.com', RESEND_BASE: base });

test('pendingAlerts picks open unalerted and closed unalerted incidents for listed apps only', () => {
  const db = openDb(':memory:');
  const down = incident(db, 'Kata');
  const up = incident(db, 'Cashew', { ended: NOW, openAlert: START });
  incident(db, 'Removed');
  incident(db, 'Kata', { openAlert: START });
  incident(db, 'Cashew', { ended: NOW, openAlert: START, closeAlert: NOW });
  const p = pendingAlerts(db, apps, NOW);
  assert.deepEqual(p.down.map((r) => r.id), [down]);
  assert.deepEqual(p.up.map((r) => r.id), [up]);
  assert.equal(p.down[0].url, 'https://kata.vexto.app');
});

test('the error comes from the last failed check inside the outage', () => {
  const db = openDb(':memory:');
  incident(db, 'Kata', { ended: NOW });
  check(db, 'Kata', START - 10 * 60_000, 'Too many redirects');
  check(db, 'Kata', START, 'ETIMEDOUT');
  check(db, 'Kata', START + 5 * 60_000, 'HTTP 502');
  check(db, 'Kata', NOW, null);
  assert.equal(pendingAlerts(db, apps, NOW).up[0].error, 'HTTP 502');
});

test('down subject names up to two apps', () => {
  assert.equal(alertEmail('down', [row()], URL).subject, 'Kata is down');
  assert.equal(alertEmail('down', [row(), row({ id: 8, app: 'Cashew' })], URL).subject, 'Kata and Cashew are down');
  assert.equal(alertEmail('down', [row(), row({ id: 8, app: 'Cashew' }), row({ id: 9, app: 'Uswati' })], URL).subject, '3 apps are down');
});

test('up subject', () => {
  const up = row({ ended_at: START + 1_500_000, duration_s: 1500 });
  assert.equal(alertEmail('up', [up], URL).subject, 'Kata is back up after 25 minutes');
  assert.equal(alertEmail('up', [up, { ...up, id: 8, app: 'Cashew' }], URL).subject, '2 apps are back up');
});

test('email body has start time, error, duration and links', () => {
  const down = alertEmail('down', [row({ error: 'ETIMEDOUT' })], URL);
  assert.match(down.text, /30 Nov.*2:10\s?pm/i);
  assert.match(down.text, /ETIMEDOUT|timed out/i);
  assert.match(down.text, /https:\/\/kata\.vexto\.app/);
  assert.match(down.text, /https:\/\/status\.vexto\.app\/insights#outage-7/);

  const up = alertEmail('up', [row({ ended_at: START + 5_400_000, duration_s: 5400 })], URL);
  assert.ok(up.text.includes(longDuration(5400)));
  assert.match(up.text, /HTTP 502/);

  const html = alertEmail('down', [row({ app: 'A<b>' })], URL).html;
  assert.ok(html.includes('A&lt;b&gt;'));
  assert.ok(!html.includes('A<b>'));
});

test('a closed outage that never got a down email only gets the up email, and both columns are set', async () => {
  const s = await stub(200);
  const db = openDb(':memory:');
  const id = incident(db, 'Kata', { ended: NOW });
  await sendAlerts(db, apps, env(s.base), NOW);
  s.close();
  assert.equal(s.bodies.length, 1);
  assert.match(String(s.bodies[0].subject), /back up/);
  assert.deepEqual(alertCols(db, id), { o: NOW, c: NOW });
});

test('sendAlerts sends one email per kind with a stable idempotency key', async () => {
  const s = await stub(200);
  const db = openDb(':memory:');
  const a = incident(db, 'Kata');
  const b = incident(db, 'Cashew');
  await sendAlerts(db, apps, env(s.base), NOW);
  s.close();
  assert.equal(s.bodies.length, 1);
  assert.deepEqual(s.bodies[0].to, ['me@example.com']);
  assert.equal(s.headers[0]['idempotency-key'], `pulse-down-${[a, b].sort((x, y) => x - y).join('-')}`);
  assert.equal(alertCols(db, a).o, NOW);
  assert.equal(alertCols(db, b).o, NOW);
});

test('a failed send leaves alerts outstanding and the next run sends them once', async () => {
  const db = openDb(':memory:');
  const id = incident(db, 'Kata');
  const bad = await stub(500);
  const lines = await sendAlerts(db, apps, env(bad.base), NOW);
  bad.close();
  assert.ok(lines.some((l) => l.includes('not sent')));
  assert.equal(alertCols(db, id).o, null);

  const good = await stub(200);
  await sendAlerts(db, apps, env(good.base), NOW + 300_000);
  await sendAlerts(db, apps, env(good.base), NOW + 600_000);
  good.close();
  assert.equal(good.bodies.length, 1);
  assert.equal(alertCols(db, id).o, NOW + 300_000);
});

test('no RESEND_API_KEY or DIGEST_TO sends nothing and says so', async () => {
  const db = openDb(':memory:');
  const id = incident(db, 'Kata');
  const lines = await sendAlerts(db, apps, {}, NOW);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /not emailed/);
  assert.equal(alertCols(db, id).o, null);
});
