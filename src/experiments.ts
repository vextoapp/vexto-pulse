// Experiment log (v5): Mo records a change to an app and the number it should move. Pulse compares
// up to 28 days before with 28 days after (the change day itself counts for neither) and, about 4
// weeks later, locks a verdict. The thresholds below are the "bigger than normal noise" rules.
import type { DatabaseSync } from 'node:sqlite';
import type { App } from './config.ts';
import { utcDay } from './usage.ts';

export type Metric = 'response' | 'uptime' | 'performance' | 'accessibility' | 'best_practices' | 'seo' | 'errors' | 'visits';
export type Verdict = 'worked' | 'no_change' | 'worse' | 'not_enough_before' | 'not_enough_after';
export type Side = { value: number | null; n: number };

export const METRICS: Record<Metric, { label: string; better: 'lower' | 'higher' }> = {
  response: { label: 'Response time', better: 'lower' },
  uptime: { label: 'Uptime', better: 'higher' },
  performance: { label: 'PageSpeed performance', better: 'higher' },
  accessibility: { label: 'PageSpeed accessibility', better: 'higher' },
  best_practices: { label: 'PageSpeed best practices', better: 'higher' },
  seo: { label: 'PageSpeed SEO', better: 'higher' },
  errors: { label: 'Errors', better: 'lower' },
  visits: { label: 'Visits', better: 'higher' },
};

const PAGESPEED = new Set<Metric>(['performance', 'accessibility', 'best_practices', 'seo']);
export const MIN_DAYS = 14;
export const MIN_RUNS = 2;
const RESPONSE_PCT = 0.2;
const UPTIME_POINTS = 0.5;
const PAGESPEED_POINTS = 10;
const ERRORS = { pct: 0.3, floor: 5 }; // floor: errors over 4 weeks
const VISITS = { pct: 0.2, floor: 10 }; // floor: visits over 4 weeks
const EPS = 1e-9; // so 2.0 → 1.6 s counts as exactly 20%

const DAY_MS = 86_400_000;
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export function windows(changedOn: string): { before: [string, string]; after: [string, string] } {
  return { before: [addDays(changedOn, -28), addDays(changedOn, -1)], after: [addDays(changedOn, 1), addDays(changedOn, 28)] };
}

export function offeredMetrics(db: DatabaseSync, app: App): Metric[] {
  const out: Metric[] = ['response', 'uptime', 'performance', 'accessibility', 'best_practices', 'seo'];
  if (db.prepare('SELECT 1 FROM sentry_daily WHERE app = ? LIMIT 1').get(app.name)) out.push('errors');
  if (!app.requests) out.push('visits');
  return out;
}

const side = (value: number | null, n: number): Side => ({ value: n ? value : null, n });

// from and to are UTC days, both included.
export function windowValue(db: DatabaseSync, app: string, metric: Metric, from: string, to: string): Side {
  if (metric === 'response') {
    const r = db
      .prepare('SELECT count(*) AS n, sum(avg_ms * checks) / sum(checks) / 1000.0 AS v FROM daily_rollups WHERE app = ? AND day BETWEEN ? AND ? AND checks > 0 AND avg_ms IS NOT NULL')
      .get(app, from, to)!;
    return side(r.v as number | null, r.n as number);
  }
  if (metric === 'uptime') {
    const r = db
      .prepare('SELECT count(*) AS n, 100.0 * sum(ok_checks) / sum(checks) AS v FROM daily_rollups WHERE app = ? AND day BETWEEN ? AND ? AND checks > 0')
      .get(app, from, to)!;
    return side(r.v as number | null, r.n as number);
  }
  if (PAGESPEED.has(metric)) {
    // metric is one of four fixed column names, never user text.
    const r = db
      .prepare(`SELECT count(*) AS n, avg(${metric}) AS v FROM pagespeed WHERE app = ? AND ts >= ? AND ts < ? AND error IS NULL AND ${metric} IS NOT NULL`)
      .get(app, Date.parse(`${from}T00:00:00Z`), Date.parse(`${addDays(to, 1)}T00:00:00Z`))!;
    return side(r.v as number | null, r.n as number);
  }
  if (metric === 'errors') {
    const r = db.prepare('SELECT count(*) AS n, sum(errors) AS s FROM sentry_daily WHERE app = ? AND day BETWEEN ? AND ?').get(app, from, to)!;
    const n = r.n as number;
    return side(n ? ((r.s as number) / n) * 7 : null, n);
  }
  // Visits: a day with no row is 0 visits, but only from the app's first row ever, and only up to
  // the last day Cloudflare was read successfully. A day it never read isn't 0 visits; it's unknown.
  const okAt = db.prepare("SELECT ok_at FROM job_runs WHERE source = 'cloudflare'").get()?.ok_at as number | null | undefined;
  if (okAt == null) return side(null, 0);
  const lastRead = addDays(utcDay(okAt), -1);
  if (lastRead < to) to = lastRead;
  const first = db.prepare('SELECT min(day) AS d FROM visits_daily WHERE app = ?').get(app)!.d as string | null;
  const start = first && first > from ? first : from;
  if (!first || start > to) return side(null, 0);
  const n = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS) + 1;
  const sum = (db.prepare('SELECT coalesce(sum(visits), 0) AS s FROM visits_daily WHERE app = ? AND day BETWEEN ? AND ?').get(app, start, to)!.s as number);
  return side((sum / n) * 7, n);
}

const enough = (metric: Metric, s: Side) => s.value != null && s.n >= (PAGESPEED.has(metric) ? MIN_RUNS : MIN_DAYS);

export function decide(metric: Metric, before: Side, after: Side): Verdict {
  if (!enough(metric, before)) return 'not_enough_before';
  if (!enough(metric, after)) return 'not_enough_after';
  const b = before.value!;
  const a = after.value!;
  const diff = a - b;
  const rel = b === 0 ? Infinity : Math.abs(diff) / b; // nothing before: only the floor decides
  let real: boolean;
  if (metric === 'response') real = rel >= RESPONSE_PCT - EPS;
  else if (metric === 'uptime') real = Math.abs(diff) >= UPTIME_POINTS - EPS;
  else if (PAGESPEED.has(metric)) real = Math.abs(diff) >= PAGESPEED_POINTS - EPS;
  else {
    const rule = metric === 'errors' ? ERRORS : VISITS;
    real = rel >= rule.pct - EPS && Math.abs(diff) * 4 >= rule.floor - EPS;
  }
  if (!real || diff === 0) return 'no_change';
  const improved = METRICS[metric].better === 'lower' ? diff < 0 : diff > 0;
  return improved ? 'worked' : 'worse';
}

const DECIDE_AFTER = 29; // days after the change day: the 28th after-day is complete by then
const MAX_WAIT = 7; // extra days a decision may wait for missing data

// Run nightly by the insights job. Locks every due verdict once and returns how many it locked.
export function decideDue(db: DatabaseSync, now: number): number {
  const today = utcDay(now);
  const cf = db.prepare("SELECT ok_at, error FROM job_runs WHERE source = 'cloudflare'").get();
  const visitsFresh = !!cf && cf.error == null && cf.ok_at != null && utcDay(cf.ok_at as number) === today;
  const due = db.prepare('SELECT id, app, metric, changed_on FROM experiments WHERE verdict IS NULL').all();
  const lock = db.prepare(`
    UPDATE experiments SET verdict = ?, before_value = ?, after_value = ?, before_n = ?, after_n = ?, decided_at = ?
    WHERE id = ? AND verdict IS NULL
  `);
  let locked = 0;
  for (const e of due) {
    const changedOn = e.changed_on as string;
    if (today < addDays(changedOn, DECIDE_AFTER)) continue;
    const metric = e.metric as Metric;
    const w = windows(changedOn);
    const before = windowValue(db, e.app as string, metric, ...w.before);
    const after = windowValue(db, e.app as string, metric, ...w.after);
    const stillWaiting = today < addDays(changedOn, DECIDE_AFTER + MAX_WAIT);
    if (stillWaiting && (!enough(metric, after) || (metric === 'visits' && !visitsFresh))) continue;
    lock.run(decide(metric, before, after), before.value, after.value, before.n, after.n, now, e.id as number);
    locked++;
  }
  return locked;
}

export const MAX_CHANGE = 120;
export const MAX_EXPECT = 200;
export const BACKDATE_DAYS = 7;
// Today's date in Sydney as YYYY-MM-DD: the date Mo sees, which can be a day ahead of UTC.
export const sydneyDay = (ms: number) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });

// Returns the new id, or the HTTP status to answer with. Text arrives already cleaned.
export function addExperiment(
  db: DatabaseSync,
  apps: App[],
  now: number,
  input: { app: string; metric: string; change: string; expect: string; changed_on: string },
): number | { status: number } {
  const app = apps.find((a) => a.name === input.app);
  if (!app) return { status: 404 };
  if (!(offeredMetrics(db, app) as string[]).includes(input.metric)) return { status: 400 };
  if (!input.change || input.change.length > MAX_CHANGE || !input.expect || input.expect.length > MAX_EXPECT) return { status: 400 };
  const day = input.changed_on;
  // A real calendar day, from 7 days back to today, in Mo's time zone (the form's date picker is local).
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || addDays(day, 0) !== day) return { status: 400 };
  const today = sydneyDay(now);
  if (day < addDays(today, -BACKDATE_DAYS) || day > today) return { status: 400 };
  const r = db
    .prepare('INSERT INTO experiments (app, change, expect, metric, changed_on, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(app.name, input.change, input.expect, input.metric, day, now);
  return Number(r.lastInsertRowid);
}

// Only while measuring: a decided experiment is part of the public record.
export function deleteExperiment(db: DatabaseSync, id: number): boolean {
  return Number(db.prepare('DELETE FROM experiments WHERE id = ? AND verdict IS NULL').run(id).changes) === 1;
}

export type ExperimentView = {
  id: number;
  app: string;
  change: string;
  expect: string;
  metric: Metric;
  changed_on: string;
  verdict: Verdict | null;
  before: Side;
  after: Side;
  verdict_on: string;
  created_at: number; // when it was recorded (and went public)
  decided_at: number | null;
};

// Newest change first. Decided rows show their locked numbers; measuring rows show live numbers,
// with the after side counted up to yesterday (today isn't complete).
export function listExperiments(db: DatabaseSync, now: number): ExperimentView[] {
  const yesterday = addDays(utcDay(now), -1);
  return db
    .prepare('SELECT * FROM experiments ORDER BY changed_on DESC, id DESC')
    .all()
    .map((r) => {
      const metric = r.metric as Metric;
      const changedOn = r.changed_on as string;
      const verdict = r.verdict as Verdict | null;
      let before: Side;
      let after: Side;
      if (verdict) {
        before = { value: r.before_value as number | null, n: r.before_n as number };
        after = { value: r.after_value as number | null, n: r.after_n as number };
      } else {
        const w = windows(changedOn);
        before = windowValue(db, r.app as string, metric, ...w.before);
        const to = w.after[1] < yesterday ? w.after[1] : yesterday;
        after = to < w.after[0] ? side(null, 0) : windowValue(db, r.app as string, metric, w.after[0], to);
      }
      return {
        id: r.id as number,
        app: r.app as string,
        change: r.change as string,
        expect: r.expect as string,
        metric,
        changed_on: changedOn,
        verdict,
        before,
        after,
        verdict_on: addDays(changedOn, DECIDE_AFTER),
        created_at: r.created_at as number,
        decided_at: (r.decided_at as number | null) ?? null,
      };
    });
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  worked: 'Worked',
  no_change: 'No clear change',
  worse: 'Got worse',
  not_enough_before: 'Not enough data before the change',
  not_enough_after: 'Not enough data after the change',
};

// "2.4 s", "99.50%", "84", "12 a week". Used on /insights and the public page.
export function formatValue(metric: Metric, v: number | null): string {
  if (v == null) return 'no data';
  if (metric === 'response') return `${v.toFixed(1)} s`;
  if (metric === 'uptime') return `${v.toFixed(2)}%`;
  if (metric === 'errors' || metric === 'visits') return `${Math.round(v).toLocaleString('en-AU')} a week`;
  return String(Math.round(v));
}

export const countLabel = (metric: Metric, n: number) =>
  PAGESPEED.has(metric) ? `${n} run${n === 1 ? '' : 's'}` : `${n} day${n === 1 ? '' : 's'}`;

// A UTC day as "1 Dec 2026". Days are UTC dates, so they're shown as dates, not times.
export const formatDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
