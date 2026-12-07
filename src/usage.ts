// Retire, grow or keep updating: one monthly-style call per app, from Lighthouse visits and the
// last GitHub commit. Pulse only suggests; it never acts. Thresholds live here so they're easy to revisit.
import type { DatabaseSync } from 'node:sqlite';
import type { App } from './config.ts';
import type { DayRequests } from './cloudflare.ts';
import type { DayVisits } from './lighthouse.ts';
import type { CommitResult } from './github.ts';

const DAY_MS = 86_400_000;
export const WINDOW_DAYS = 28; // visits are summed over the 28 full UTC days ending yesterday
export const RETIRE_BELOW = 50; // visits in the window
export const GROW_AT = 200; // visits in the window
export const STALE_COMMIT_DAYS = 90; // "untouched" means no commit for longer than this
export const STOPPED_DAYS = 14; // reported before, nothing this recently: check the snippet
export const STALE_RUN_DAYS = 3; // Lighthouse unread this long: hold every call

export type Call = 'grow' | 'keep' | 'retire';
export type AppUsage = {
  app: string;
  state: 'none' | 'collecting' | 'stopped' | 'ready';
  visits28: number;
  committed_at: number | null; // null when unknown: no repo, empty repo, or GitHub unread
  commit_note: string | null; // why committed_at is null
  call: Call | null;
};
export type Usage = {
  total: number;
  reporting: number;
  ready: number;
  paused: { ok_at: number | null; error: string | null } | null; // set: the numbers are too old for calls
  apps: AppUsage[]; // apps with visits from Lighthouse; total, reporting and ready count only these
  requests: { app: string; requests28: number; since: string | null }[]; // apps with `requests: true` that have rows; since: first day when under 4 weeks
};

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function usageCall(visits28: number, committedAt: number | null, now: number): Call | null {
  if (visits28 >= GROW_AT) return 'grow';
  if (committedAt == null || now - committedAt <= STALE_COMMIT_DAYS * DAY_MS) return null;
  return visits28 >= RETIRE_BELOW ? 'keep' : 'retire';
}

// Replaces each app's days from `from` to `to` with what Lighthouse sent (a day it didn't send had no visits),
// and returns how many apps it sent visits for. Days before the window are kept.
export function storeVisits(db: DatabaseSync, apps: App[], visits: Map<string, DayVisits[]>, from: string, to: string): number {
  const clear = db.prepare('DELETE FROM visits_daily WHERE app = ? AND day BETWEEN ? AND ?');
  const insert = db.prepare('INSERT INTO visits_daily (app, day, visits) VALUES (?, ?, ?)');
  let matched = 0;
  for (const app of apps) {
    clear.run(app.name, from, to);
    const days = visits.get(app.name);
    if (!days) continue;
    matched++;
    for (const d of days) if (d.day >= from && d.day <= to) insert.run(app.name, d.day, d.visits);
  }
  return matched;
}

export function storeRequests(db: DatabaseSync, app: string, days: DayRequests[]): void {
  const upsert = db.prepare(
    'INSERT INTO requests_daily (app, day, requests) VALUES (?, ?, ?) ON CONFLICT (app, day) DO UPDATE SET requests = excluded.requests',
  );
  for (const d of days) upsert.run(app, d.day, d.requests);
}

// A failed read keeps the last known date, so one bad day doesn't erase it.
export function storeCommit(db: DatabaseSync, app: string, r: CommitResult, ts: number): void {
  db.prepare(`
    INSERT INTO last_commit (app, committed_at, checked_at, error) VALUES (?, ?, ?, ?)
    ON CONFLICT (app) DO UPDATE SET
      committed_at = CASE WHEN excluded.error IS NULL THEN excluded.committed_at ELSE last_commit.committed_at END,
      checked_at = excluded.checked_at, error = excluded.error
  `).run(app, r.committed_at, ts, r.error);
}

// error null: a successful read at ts. Otherwise the last successful time is kept.
export function recordRun(db: DatabaseSync, source: string, ts: number, error: string | null): void {
  db.prepare(`
    INSERT INTO job_runs (source, ok_at, error) VALUES (?, ?, ?)
    ON CONFLICT (source) DO UPDATE SET
      ok_at = CASE WHEN excluded.error IS NULL THEN excluded.ok_at ELSE job_runs.ok_at END, error = excluded.error
  `).run(source, error == null ? ts : null, error);
}

export function getUsage(db: DatabaseSync, apps: App[], now: number): Usage {
  const run = db.prepare("SELECT ok_at, error FROM job_runs WHERE source = 'lighthouse'").get();
  const okAt = (run?.ok_at as number | null | undefined) ?? null;
  const paused = okAt == null || okAt < now - STALE_RUN_DAYS * DAY_MS ? { ok_at: okAt, error: (run?.error as string | null | undefined) ?? null } : null;

  const visitsQ = db.prepare(`
    SELECT min(day) AS first, max(day) AS last,
      sum(CASE WHEN day BETWEEN :from AND :to THEN visits ELSE 0 END) AS v
    FROM visits_daily WHERE app = :app
  `);
  const commitQ = db.prepare('SELECT committed_at, checked_at, error FROM last_commit WHERE app = ?');
  // The window follows the last successful read, not the clock, so the page sums exactly the days
  // the job stored, whatever time it's opened.
  const ref = okAt ?? now;
  const from = utcDay(ref - WINDOW_DAYS * DAY_MS);
  const to = utcDay(ref - DAY_MS);
  const recent = utcDay(ref - STOPPED_DAYS * DAY_MS);

  // A commit date GitHub can no longer confirm counts as unknown, so a frozen date never ages into Retire.
  const commit = (app: App): { at: number | null; note: string | null } => {
    if (!app.repo) return { at: null, note: 'no repo linked' };
    const c = commitQ.get(app.name);
    if (!c) return { at: null, note: 'GitHub not read yet' };
    if (c.error) return { at: null, note: `GitHub couldn’t be read (${c.error as string})` };
    const age = Math.floor((now - (c.checked_at as number)) / DAY_MS);
    if (age >= STALE_RUN_DAYS) return { at: null, note: `GitHub not read for ${age} days` };
    return c.committed_at == null ? { at: null, note: 'no commits yet' } : { at: c.committed_at as number, note: null };
  };

  const requestsQ = db.prepare('SELECT count(*) AS n, sum(requests) AS r, min(day) AS first FROM requests_daily WHERE app = ? AND day BETWEEN ? AND ?');
  const requests = apps
    .filter((a) => a.requests)
    .map((a) => ({ app: a.name, row: requestsQ.get(a.name, from, to)! }))
    .filter(({ row }) => (row.n as number) > 0)
    .map(({ app, row }) => ({ app, requests28: row.r as number, since: (row.first as string) > from ? (row.first as string) : null }));

  const out = apps.filter((a) => !a.requests).map((app): AppUsage => {
    const r = visitsQ.get({ app: app.name, from, to })!;
    const first = r.first as string | null;
    const last = r.last as string | null;
    const visits28 = (r.v as number | null) ?? 0;
    const { at: committed_at, note: commit_note } = commit(app);
    let state: AppUsage['state'];
    if (!first) state = 'none';
    else if (last! < recent) state = 'stopped';
    else if (first > from) state = 'collecting';
    else state = 'ready';
    const call = state === 'ready' && !paused ? usageCall(visits28, committed_at, now) : null;
    return { app: app.name, state, visits28, committed_at, commit_note, call };
  });

  return {
    total: out.length,
    reporting: out.filter((a) => a.state !== 'none').length,
    ready: out.filter((a) => a.state === 'ready').length,
    paused,
    apps: out,
    requests,
  };
}
