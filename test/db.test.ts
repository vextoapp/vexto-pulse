import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.ts';

// A database as it was before v4: incidents without the alert and note columns.
function oldDb(setup: (db: DatabaseSync) => void): string {
  const path = join(mkdtempSync(join(tmpdir(), 'pulse-db-')), 'pulse.db');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE checks (id INTEGER PRIMARY KEY, app TEXT NOT NULL, ts INTEGER NOT NULL, ok INTEGER NOT NULL,
      status INTEGER, ms INTEGER, tls_days INTEGER, error TEXT) STRICT;
    CREATE TABLE incidents (id INTEGER PRIMARY KEY, app TEXT NOT NULL, started_at INTEGER NOT NULL,
      ended_at INTEGER, duration_s INTEGER) STRICT;
  `);
  setup(db);
  db.close();
  return path;
}

const columns = (db: DatabaseSync) => db.prepare('PRAGMA table_info(incidents)').all().map((c) => c.name);
const row = (db: DatabaseSync, app: string) => db.prepare('SELECT * FROM incidents WHERE app = ?').get(app)!;

test('migration adds the columns', () => {
  const db = openDb(oldDb(() => {}));
  for (const c of ['open_alert_at', 'close_alert_at', 'note']) assert.ok(columns(db).includes(c), c);
  db.close();
});

test('migration marks existing incidents as alerted', () => {
  const db = openDb(
    oldDb((d) => {
      d.exec("INSERT INTO incidents (app, started_at, ended_at, duration_s) VALUES ('Cashew', 1, 2, 0)");
      d.exec("INSERT INTO incidents (app, started_at) VALUES ('Kata', 1)");
    }),
  );
  for (const app of ['Cashew', 'Kata']) {
    assert.equal(typeof row(db, app).open_alert_at, 'number');
    assert.equal(typeof row(db, app).close_alert_at, 'number');
  }
  assert.equal(row(db, 'Kata').ended_at, null);
  db.close();
});

test('migration closes the orphaned Oswathi incident', () => {
  const db = openDb(
    oldDb((d) => {
      d.exec("INSERT INTO incidents (app, started_at) VALUES ('Oswathi', 1000)");
      d.exec("INSERT INTO checks (app, ts, ok) VALUES ('Oswathi', 1000, 0), ('Oswathi', 5000, 0)");
    }),
  );
  assert.equal(row(db, 'Oswathi').ended_at, 5000);
  assert.equal(row(db, 'Oswathi').duration_s, 4);
  db.close();

  const bare = openDb(oldDb((d) => d.exec("INSERT INTO incidents (app, started_at) VALUES ('Oswathi', 1000)")));
  assert.equal(row(bare, 'Oswathi').ended_at, 1000);
  assert.equal(row(bare, 'Oswathi').duration_s, 0);
  bare.close();
});

test('opening the same file twice migrates once', () => {
  const path = oldDb(() => {});
  const first = openDb(path);
  first.exec("INSERT INTO incidents (app, started_at) VALUES ('Kata', 1)");
  first.close();
  const again = openDb(path);
  assert.equal(row(again, 'Kata').open_alert_at, null);
  assert.equal(row(again, 'Kata').close_alert_at, null);
  again.close();
});

test('a fresh in-memory database has the columns', () => {
  const db = openDb(':memory:');
  assert.ok(columns(db).includes('note'));
  db.exec("INSERT INTO incidents (app, started_at) VALUES ('Kata', 1)");
  assert.equal(row(db, 'Kata').open_alert_at, null);
  db.close();
});
