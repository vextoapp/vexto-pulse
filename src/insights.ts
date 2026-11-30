// One daily run: Sentry error counts, Cloudflare visits and GitHub last commits every run,
// PageSpeed scores weekly (failed apps are retried daily).
// Run at 04:30 by the systemd timer (deploy/vexto-pulse-insights.timer). Secrets come from env.
import { loadApps } from './config.ts';
import { openDb } from './db.ts';
import { failedApps, pagespeedDue, runPagespeed } from './pagespeed.ts';
import { fetchSentryDaily, sentrySlug } from './sentry.ts';
import { fetchRequests, fetchVisits, fetchZones, normalHost, zoneFor } from './cloudflare.ts';
import { fetchLastCommit } from './github.ts';
import { decideDue } from './experiments.ts';
import { WINDOW_DAYS, recordRun, storeCommit, storeRequests, storeVisits, utcDay } from './usage.ts';

const apps = loadApps();
const db = openDb();
const ts = Date.now();
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

try {
  // Sentry
  const token = process.env.SENTRY_TOKEN;
  if (!token) {
    console.log('Sentry: skipped (no SENTRY_TOKEN)');
  } else {
    try {
      const daily = await fetchSentryDaily(
        token,
        process.env.SENTRY_ORG ?? 'vexto-apps',
        process.env.SENTRY_HOST ?? 'de.sentry.io',
      );
      const upsert = db.prepare(
        'INSERT INTO sentry_daily (app, day, errors) VALUES (?, ?, ?) ON CONFLICT (app, day) DO UPDATE SET errors = excluded.errors',
      );
      let linked = 0;
      db.exec('BEGIN');
      for (const app of apps) {
        const days = daily.get(sentrySlug(app.name));
        if (!days) continue;
        linked++;
        for (const d of days) upsert.run(app.name, d.day, d.errors);
      }
      db.exec('COMMIT');
      console.log(`Sentry: ${linked} of ${apps.length} apps linked`);
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      console.log(`Sentry: failed: ${message(err)}`);
    }
  }

  // Cloudflare Web Analytics: visits per app for the 28 full UTC days ending yesterday.
  const cfToken = process.env.CF_API_TOKEN;
  const cfAccount = process.env.CF_ACCOUNT_ID;
  if (!cfToken || !cfAccount) {
    console.log('Cloudflare: skipped (no CF_API_TOKEN or CF_ACCOUNT_ID)');
  } else {
    try {
      const visits = await fetchVisits(cfToken, cfAccount, utcDay(ts - WINDOW_DAYS * 86_400_000), utcDay(ts - 86_400_000));
      db.exec('BEGIN');
      const matched = storeVisits(db, apps, visits);
      recordRun(db, 'cloudflare', ts, null);
      db.exec('COMMIT');
      console.log(`Cloudflare: ${matched} of ${apps.filter((a) => !a.requests).length} apps reporting visits`);
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      console.log(`Cloudflare: failed: ${message(err)}`);
      try {
        recordRun(db, 'cloudflare', ts, message(err));
      } catch (e) {
        console.log(`Cloudflare: couldn't record the failure: ${message(e)}`);
      }
    }
  }

  // Cloudflare request counts for apps with no Web Analytics by design (Luna). Information only.
  const requestApps = apps.filter((a) => a.requests);
  if (cfToken && requestApps.length) {
    try {
      const zones = await fetchZones(cfToken);
      for (const app of requestApps) {
        const host = normalHost(new URL(app.url).host);
        const zone = zoneFor(host, zones);
        if (!zone) {
          console.log(`${app.name}: requests skipped (no Cloudflare zone for ${host})`);
          continue;
        }
        const days = await fetchRequests(cfToken, zone.id, host, utcDay(ts - WINDOW_DAYS * 86_400_000), utcDay(ts - 86_400_000));
        storeRequests(db, app.name, days);
        console.log(`${app.name}: ${days.reduce((n, d) => n + d.requests, 0)} requests over ${days.length} days`);
      }
    } catch (err) {
      console.log(`Cloudflare requests: failed: ${message(err)}`);
    }
  }

  // GitHub: the last commit of each app that names its repo. One request at a time.
  const ghToken = process.env.GITHUB_TOKEN;
  if (!ghToken) {
    console.log('GitHub: skipped (no GITHUB_TOKEN)');
  } else {
    try {
      const linked = apps.filter((a) => a.repo);
      let read = 0;
      for (const app of linked) {
        const r = await fetchLastCommit(ghToken, app.repo!);
        storeCommit(db, app.name, r, ts);
        if (r.error) console.log(`${app.name}: GitHub failed: ${r.error}`);
        else read++;
      }
      console.log(`GitHub: ${read} of ${linked.length} repos read`);
    } catch (err) {
      console.log(`GitHub: failed: ${message(err)}`);
    }
  }

  // PageSpeed
  const key = process.env.PAGESPEED_KEY;
  if (!key) {
    console.log('PageSpeed: skipped (no PAGESPEED_KEY)');
  } else {
    // Weekly: every app. In between: only apps whose last run failed.
    const full = pagespeedDue(db, ts) || process.env.PULSE_FORCE_PAGESPEED === '1';
    const failed = failedApps(db);
    const todo = full ? apps : apps.filter((a) => failed.has(a.name));
    if (!full) {
      console.log(
        todo.length
          ? `PageSpeed: retrying ${todo.length} failed app${todo.length === 1 ? '' : 's'}`
          : 'PageSpeed: skipped (last successful run was under 6 days ago)',
      );
    }
    const insert = db.prepare(
      'INSERT INTO pagespeed (app, ts, performance, accessibility, best_practices, seo, error) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const app of todo) {
      const r = await runPagespeed(app.url, key); // one at a time: responses are ~1 MB each
      insert.run(app.name, ts, r.performance, r.accessibility, r.best_practices, r.seo, r.error);
      console.log(
        r.error
          ? `${app.name}: failed: ${r.error}`
          : `${app.name}: perf ${r.performance ?? '-'} a11y ${r.accessibility ?? '-'} bp ${r.best_practices ?? '-'} seo ${r.seo ?? '-'}`,
      );
    }
  }

  // Experiments (v5): lock every verdict that's due. Runs after Cloudflare, so tonight's visits count.
  try {
    console.log(`Experiments: decided ${decideDue(db, Date.now())}`);
  } catch (err) {
    console.log(`Experiments: failed: ${message(err)}`);
  }
} finally {
  db.close();
}
