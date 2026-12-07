import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRequests, parseZones, zoneFor } from '../src/cloudflare.ts';

test('parseZones lists zone ids and names, and throws on failure', () => {
  assert.deepEqual(parseZones({ success: true, result: [{ id: 'z1', name: 'vexto.app', status: 'active' }] }), [{ id: 'z1', name: 'vexto.app' }]);
  assert.throws(() => parseZones({ success: false, errors: [{ message: 'Authentication error' }], result: null }), /Cloudflare zones: Authentication error/);
});

test('zoneFor picks the zone the host belongs to', () => {
  const zones = [{ id: 'a', name: 'vexto.app' }, { id: 'b', name: 'stackmark.dev' }, { id: 'c', name: 'pp.vexto.app' }];
  assert.equal(zoneFor('luna.vexto.app', zones)?.id, 'a');
  assert.equal(zoneFor('x.pp.vexto.app', zones)?.id, 'c');
  assert.equal(zoneFor('vexto.app', zones)?.id, 'a');
  assert.equal(zoneFor('notvexto.app', zones), undefined);
});

test('parseRequests counts requests per day, sorted, and throws on errors', () => {
  const row = (count: number, date: string) => ({ count, dimensions: { date } });
  const json = { data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: [row(24, '2026-11-30'), row(2233, '2026-11-29')] }] } }, errors: null };
  assert.deepEqual(parseRequests(json), [{ day: '2026-11-29', requests: 2233 }, { day: '2026-11-30', requests: 24 }]);
  assert.throws(() => parseRequests({ data: null, errors: [{ message: 'no permission' }] }), /Cloudflare: no permission/);
  assert.throws(() => parseRequests({ data: { viewer: { zones: [] } } }), /zone not found/);
});
