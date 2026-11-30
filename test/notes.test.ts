import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { cleanNote, saveNote } from '../src/notes.ts';

const apps = [{ name: 'Kata', url: 'https://kata.vexto.app', category: 'Test', description: 'x' }];

function setup() {
  const db = openDb(':memory:');
  const id = Number(db.prepare("INSERT INTO incidents (app, started_at) VALUES ('Kata', 1)").run().lastInsertRowid);
  const removed = Number(db.prepare("INSERT INTO incidents (app, started_at) VALUES ('Gone', 1)").run().lastInsertRowid);
  const note = (i = id) => db.prepare('SELECT note FROM incidents WHERE id = ?').get(i)!.note;
  return { db, id, removed, note };
}


test('cleanNote strips control characters and line breaks', () => {
  assert.equal(cleanNote('  Railway\nrestart\u0007  '), 'Railway restart');
  assert.equal(cleanNote('a\r\n\tb'), 'a b');
});

test('saved note round-trips and empty clears it', () => {
  const { db, id, removed, note } = setup();
  assert.equal(saveNote(db, apps, id, 'Railway restart'), true);
  assert.equal(note(), 'Railway restart');
  assert.equal(saveNote(db, apps, id, ''), true);
  assert.equal(note(), null);
  assert.equal(saveNote(db, apps, removed, 'x'), false);
  assert.equal(saveNote(db, apps, 999, 'x'), false);
});
