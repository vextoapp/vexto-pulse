import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderExperiments } from '../src/render-experiments.ts';
import type { ExperimentView } from '../src/experiments.ts';

const exp = (over: Partial<ExperimentView> = {}): ExperimentView => ({
  id: 1, app: 'Cashew', change: 'Moved from Replit to Railway', expect: 'Pages respond faster', metric: 'response',
  changed_on: '2026-12-01', created_at: Date.parse('2026-12-02T01:00:00Z'), decided_at: Date.parse('2027-01-02T17:30:00Z'), verdict: 'worked', before: { value: 2.4, n: 28 }, after: { value: 0.6, n: 28 }, verdict_on: '2026-12-30', ...over,
});

test('lists experiments with real numbers and verdicts', () => {
  const html = renderExperiments([exp(), exp({ id: 2, verdict: null, after: { value: null, n: 0 }, verdict_on: '2027-01-20' })]);
  assert.match(html, /Worked/);
  assert.match(html, /2\.4 s/);
  assert.match(html, /0\.6 s/);
  assert.match(html, /28 days/);
  assert.match(html, /Expected: Pages respond faster/);
  assert.match(html, /Measuring, verdict on/);
});

test('empty state', () => {
  assert.match(renderExperiments([]), /No experiments yet\./);
});

test('intro states the rules', () => {
  const html = renderExperiments([]);
  assert.match(html, /4 weeks/);
  assert.match(html, /stay published/);
});

test('escapes experiment text', () => {
  const html = renderExperiments([exp({ change: '<script>x</script>', expect: '"q"' })]);
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(html.includes('&quot;q&quot;'));
  assert.ok(!html.includes('<script>x'));
});

test('no private data', () => {
  const html = renderExperiments([exp()]);
  assert.ok(!html.includes('name="form"'));
  assert.ok(!html.includes('<form'));
});

test('shows when it was recorded and when it was decided', () => {
  const html = renderExperiments([exp()]);
  assert.match(html, /recorded 2 Dec 2026/i);
  assert.match(html, /verdict 3 Jan 2027/);
});
