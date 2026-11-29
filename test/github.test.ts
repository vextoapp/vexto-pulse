import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchLastCommit, parseLastCommit } from '../src/github.ts';

const commit = (date: string) => [{ commit: { committer: { date } } }];

test('parseLastCommit reads the committer date', () => {
  assert.equal(parseLastCommit(commit('2026-08-01T10:00:00Z')), Date.parse('2026-08-01T10:00:00Z'));
});

test('parseLastCommit of an empty list is null', () => {
  assert.equal(parseLastCommit([]), null);
});

test('fetchLastCommit builds the URL and headers', async () => {
  const calls: [string, Record<string, string>][] = [];
  const get = async (url: string, headers: Record<string, string> = {}) => {
    calls.push([url, headers]);
    return commit('2026-11-01T00:00:00Z');
  };
  const r = await fetchLastCommit('T', 'a b', get);
  assert.deepEqual(r, { committed_at: Date.parse('2026-11-01T00:00:00Z'), error: null });
  assert.equal(calls[0][0], 'https://api.github.com/repos/vextoapp/a%20b/commits?per_page=1');
  assert.equal(calls[0][1].authorization, 'Bearer T');
  assert.equal(calls[0][1].accept, 'application/vnd.github+json');
  assert.equal(calls[0][1]['x-github-api-version'], '2026-03-10');
});

test('fetchLastCommit treats 409 as an empty repo', async () => {
  const r = await fetchLastCommit('T', 'empty', async () => { throw new Error('HTTP 409'); });
  assert.deepEqual(r, { committed_at: null, error: null });
});

test('fetchLastCommit keeps the error, not the throw', async () => {
  const r = await fetchLastCommit('T', 'gone', async () => { throw new Error('HTTP 404'); });
  assert.deepEqual(r, { committed_at: null, error: 'HTTP 404' });
});
