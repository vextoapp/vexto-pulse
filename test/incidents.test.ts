import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideIncident } from '../src/incidents.ts';

const MIN = 60_000;
const up = (ts: number) => ({ ts, ok: true });
const down = (ts: number) => ({ ts, ok: false });

test('no checks yet: nothing happens', () => {
  assert.deepEqual(decideIncident([], null), { type: 'none' });
});

test('all good: nothing happens', () => {
  assert.deepEqual(decideIncident([up(0), up(5 * MIN)], null), { type: 'none' });
});

test('a single failed check is a blip, not an incident', () => {
  assert.deepEqual(decideIncident([up(0), down(5 * MIN)], null), { type: 'none' });
  assert.deepEqual(decideIncident([down(0)], null), { type: 'none' });
});

test('two failed checks in a row open an incident starting at the first failure', () => {
  assert.deepEqual(decideIncident([down(5 * MIN), down(10 * MIN)], null), {
    type: 'open',
    started_at: 5 * MIN,
  });
});

test('further failures keep the open incident open', () => {
  const open = { id: 1, started_at: 5 * MIN };
  assert.deepEqual(decideIncident([down(10 * MIN), down(15 * MIN)], open), { type: 'none' });
});

test('a successful check closes the open incident with its duration', () => {
  const open = { id: 7, started_at: 5 * MIN };
  assert.deepEqual(decideIncident([down(15 * MIN), up(20 * MIN)], open), {
    type: 'close',
    id: 7,
    ended_at: 20 * MIN,
    duration_s: 15 * 60,
  });
});

test('after recovery, one failure is a blip again; two open a new incident', () => {
  assert.deepEqual(decideIncident([up(20 * MIN), down(25 * MIN)], null), { type: 'none' });
  assert.deepEqual(decideIncident([down(25 * MIN), down(30 * MIN)], null), {
    type: 'open',
    started_at: 25 * MIN,
  });
});

test('two failures with a long gap between them are not consecutive', () => {
  // The Pi was off for 2 days: the failure before and the failure after don't make an outage.
  assert.deepEqual(decideIncident([down(0), down(2 * 24 * 60 * MIN)], null), { type: 'none' });
  // Just over the limit is a gap; the limit itself still counts as consecutive.
  assert.deepEqual(decideIncident([down(0), down(10 * MIN + 1)], null), { type: 'none' });
  assert.deepEqual(decideIncident([down(0), down(10 * MIN)], null), { type: 'open', started_at: 0 });
});

test('after a gap, the next failure opens the incident from the first failure after the gap', () => {
  const back = 2 * 24 * 60 * MIN;
  assert.deepEqual(decideIncident([down(back), down(back + 5 * MIN)], null), { type: 'open', started_at: back });
});

test('an open incident closes at the last failure Pulse saw when a gap comes before the recovery', () => {
  // Kata went down at 0, the Pi was off from 20 minutes until 2 days later, then Kata was fine.
  const open = { id: 3, started_at: 0 };
  const back = 2 * 24 * 60 * MIN;
  assert.deepEqual(decideIncident([down(20 * MIN), up(back)], open), {
    type: 'close',
    id: 3,
    ended_at: 20 * MIN,
    duration_s: 20 * 60,
  });
  // Exactly the limit is still consecutive, so the recovery check ends it.
  assert.deepEqual(decideIncident([down(20 * MIN), up(30 * MIN)], open), {
    type: 'close',
    id: 3,
    ended_at: 30 * MIN,
    duration_s: 30 * 60,
  });
  // A failure after the gap keeps it open.
  assert.deepEqual(decideIncident([down(20 * MIN), down(back)], open), { type: 'none' });
});
