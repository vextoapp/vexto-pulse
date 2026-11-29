import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseVisits } from '../src/cloudflare.ts';

const fixture = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));

test('parseVisits groups rows by host and day', () => {
  assert.deepEqual(parseVisits(fixture('cloudflare-rum.json')).get('kata.vexto.app'), [
    { day: '2026-11-27', visits: 12 },
    { day: '2026-11-28', visits: 7 },
  ]);
});

test('parseVisits lower-cases hosts', () => {
  assert.deepEqual(parseVisits(fixture('cloudflare-rum.json')).get('basil.vexto.app'), [{ day: '2026-11-28', visits: 3 }]);
});

test('parseVisits throws on GraphQL errors', () => {
  assert.throws(() => parseVisits({ data: null, errors: [{ message: 'not authorized' }] }), /Cloudflare: not authorized/);
});

test('parseVisits of an account with no sites is empty', () => {
  assert.equal(parseVisits({ data: { viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: [] }] } }, errors: null }).size, 0);
});

test('parseVisits sums a host that appears twice on one day', () => {
  const row = (v: number, host: string) => ({ sum: { visits: v }, dimensions: { date: '2026-11-28', requestHost: host } });
  const json = { data: { viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: [row(2, 'a.vexto.app'), row(3, 'A.vexto.app.')] }] } } };
  assert.deepEqual(parseVisits(json).get('a.vexto.app'), [{ day: '2026-11-28', visits: 5 }]);
});

test('parseVisits rounds fractional visit estimates', () => {
  const json = { data: { viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: [{ sum: { visits: 12.6 }, dimensions: { date: '2026-11-28', requestHost: 'a.vexto.app' } }] }] } } };
  assert.deepEqual(parseVisits(json).get('a.vexto.app'), [{ day: '2026-11-28', visits: 13 }]);
});

test('parseVisits throws when the account is not found', () => {
  assert.throws(() => parseVisits({ data: { viewer: { accounts: [] } }, errors: null }), /Cloudflare: account not found/);
});
