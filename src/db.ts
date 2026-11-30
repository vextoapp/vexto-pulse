import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// All timestamps are Unix epoch milliseconds. Days in daily_rollups are UTC dates.
export function openDb(path = process.env.PULSE_DB ?? 'data/pulse.db'): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS checks (
      id       INTEGER PRIMARY KEY,
      app      TEXT NOT NULL,
      ts       INTEGER NOT NULL,
      ok       INTEGER NOT NULL,
      status   INTEGER,
      ms       INTEGER,
      tls_days INTEGER,
      error    TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS checks_app_ts ON checks (app, ts);

    CREATE TABLE IF NOT EXISTS incidents (
      id         INTEGER PRIMARY KEY,
      app        TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at   INTEGER,
      duration_s INTEGER
    ) STRICT;

    CREATE TABLE IF NOT EXISTS daily_rollups (
      app       TEXT NOT NULL,
      day       TEXT NOT NULL,
      checks    INTEGER NOT NULL,
      ok_checks INTEGER NOT NULL,
      avg_ms    REAL,
      PRIMARY KEY (app, day)
    ) STRICT;

    -- Runs where many apps failed and the reference site failed too: Pulse itself was offline.
    CREATE TABLE IF NOT EXISTS pulse_offline (
      ts     INTEGER PRIMARY KEY,
      failed INTEGER NOT NULL
    ) STRICT;

    -- v3 weekly digests, stored as sent. A row with emailed_at set is never rewritten.
    CREATE TABLE IF NOT EXISTS digests (
      week        TEXT PRIMARY KEY,
      created_at  INTEGER NOT NULL,
      data        TEXT NOT NULL,
      emailed_at  INTEGER,
      email_error TEXT
    ) STRICT;

    -- v2 insights. Scores are 0–100, null when a category failed or the whole run failed (error set).
    CREATE TABLE IF NOT EXISTS pagespeed (
      app            TEXT NOT NULL,
      ts             INTEGER NOT NULL,
      performance    INTEGER,
      accessibility  INTEGER,
      best_practices INTEGER,
      seo            INTEGER,
      error          TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pagespeed_app_ts ON pagespeed (app, ts);

    -- Accepted Sentry error events per app per UTC day. No rows for an app = no Sentry project.
    CREATE TABLE IF NOT EXISTS sentry_daily (
      app    TEXT NOT NULL,
      day    TEXT NOT NULL,
      errors INTEGER NOT NULL,
      PRIMARY KEY (app, day)
    ) STRICT;

    -- Experiments (v5). changed_on is a UTC day. The verdict columns stay null while measuring and
    -- never change once set.
    CREATE TABLE IF NOT EXISTS experiments (
      id           INTEGER PRIMARY KEY,
      app          TEXT NOT NULL,
      change       TEXT NOT NULL,
      expect       TEXT NOT NULL,
      metric       TEXT NOT NULL,
      changed_on   TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      verdict      TEXT,
      before_value REAL,
      after_value  REAL,
      before_n     INTEGER,
      after_n      INTEGER,
      decided_at   INTEGER
    ) STRICT;

    -- Cloudflare Web Analytics visits per app per UTC day. Days with no visits have no row.
    CREATE TABLE IF NOT EXISTS visits_daily (
      app    TEXT NOT NULL,
      day    TEXT NOT NULL,
      visits INTEGER NOT NULL,
      PRIMARY KEY (app, day)
    ) STRICT;

    -- Cloudflare edge request counts per UTC day, for apps without Web Analytics by design.
    CREATE TABLE IF NOT EXISTS requests_daily (
      app      TEXT NOT NULL,
      day      TEXT NOT NULL,
      requests INTEGER NOT NULL,
      PRIMARY KEY (app, day)
    ) STRICT;

    -- Last GitHub commit per app with a repo. A failed read keeps committed_at and sets error.
    CREATE TABLE IF NOT EXISTS last_commit (
      app          TEXT PRIMARY KEY,
      committed_at INTEGER,
      checked_at   INTEGER NOT NULL,
      error        TEXT
    ) STRICT;

    -- Last successful read per outside source (ok_at), and the latest error if the last read failed.
    CREATE TABLE IF NOT EXISTS job_runs (
      source TEXT PRIMARY KEY,
      ok_at  INTEGER,
      error  TEXT
    ) STRICT;
  `);
  migrateV4(db);
  return db;
}

// One-time v4 migration: outage alert and note columns. Every incident that already exists is marked
// as alerted, so nothing from before v4 is ever emailed. IMMEDIATE makes a second process (web server
// and checker start together) wait, then find the columns there and skip.
function migrateV4(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const cols = db.prepare('PRAGMA table_info(incidents)').all().map((c) => c.name);
    if (!cols.includes('note')) {
      db.exec(`
        ALTER TABLE incidents ADD COLUMN open_alert_at INTEGER;
        ALTER TABLE incidents ADD COLUMN close_alert_at INTEGER;
        ALTER TABLE incidents ADD COLUMN note TEXT;
      `);
      const now = Date.now();
      db.prepare('UPDATE incidents SET open_alert_at = ?, close_alert_at = ?').run(now, now);
      // Oswathi is Uswati's name before the rename; its outage could never close on its own.
      db.exec(`
        UPDATE incidents SET ended_at = coalesce((SELECT max(ts) FROM checks WHERE app = 'Oswathi'), started_at)
        WHERE app = 'Oswathi' AND ended_at IS NULL;
        UPDATE incidents SET duration_s = round((ended_at - started_at) / 1000.0)
        WHERE app = 'Oswathi' AND duration_s IS NULL;
      `);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
