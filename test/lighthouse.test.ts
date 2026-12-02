import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getUsage, usageLines } from '../src/lighthouse.ts';

const row = { app: 'stackmark', name: 'Stackmark', visits: 312, northStar: 120, visitorActivation: 0.08, memberActivation: 0.5, activeMembers: 14, agentCalls: 540, change: { visits: 0.08, northStar: 0.18, agentCalls: -0.1 } };

test('reads last week from Lighthouse on the same Pi', async () => {
  let asked = '';
  const rows = await getUsage('2026-11-23', {}, async (url) => { asked = url; return [row]; });
  assert.equal(asked, 'http://127.0.0.1:3100/api/weekly?week=2026-11-23');
  assert.deepEqual(rows, [row]);
});
test('Lighthouse down or answering nonsense: no usage section', async () => {
  assert.equal(await getUsage('2026-11-23', {}, async () => { throw new Error('ECONNREFUSED'); }), null);
  assert.equal(await getUsage('2026-11-23', {}, async () => ({ not: 'a list' })), null);
});
test('one line per app', () => {
  assert.deepEqual(usageLines([row]), ['Stackmark: 312 visits (+8%), North Star 120 (+18%), 540 agent calls (−10%).']);
  assert.deepEqual(usageLines([{ ...row, agentCalls: null, change: { visits: null, northStar: null, agentCalls: null } }]), ['Stackmark: 312 visits, North Star 120.']);
});
