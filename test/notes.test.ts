import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { openDb } from '../src/db.ts';
import { cleanNote, saveNote, handleNotePost } from '../src/notes.ts';

const ORIGIN = 'https://status.vexto.app';
const apps = [{ name: 'Kata', url: 'https://kata.vexto.app', category: 'Test', description: 'x' }];

function setup() {
  const db = openDb(':memory:');
  const id = Number(db.prepare("INSERT INTO incidents (app, started_at) VALUES ('Kata', 1)").run().lastInsertRowid);
  const removed = Number(db.prepare("INSERT INTO incidents (app, started_at) VALUES ('Gone', 1)").run().lastInsertRowid);
  const note = (i = id) => db.prepare('SELECT note FROM incidents WHERE id = ?').get(i)!.note;
  return { db, id, removed, note };
}

function req(body: string, headers: Record<string, string> = {}): IncomingMessage {
  const r = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  r.headers = { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...headers };
  return r;
}
const form = (id: number | string, note: string) => new URLSearchParams({ id: String(id), note }).toString();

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

test('foreign or missing origin is rejected', async () => {
  const { db, id, note } = setup();
  assert.equal((await handleNotePost(req(form(id, 'x'), { origin: 'https://evil.example' }), db, apps, ORIGIN)).status, 403);
  const noOrigin = req(form(id, 'x'));
  delete noOrigin.headers.origin;
  assert.equal((await handleNotePost(noOrigin, db, apps, ORIGIN)).status, 403);
  assert.equal(note(), null);
});

test('bad requests are refused', async () => {
  const { db, id, note } = setup();
  assert.equal((await handleNotePost(req(form(id, 'x'), { 'content-type': 'text/plain' }), db, apps, ORIGIN)).status, 400);
  assert.equal((await handleNotePost(req(form(id, 'x'.repeat(3000))), db, apps, ORIGIN)).status, 413);
  assert.equal((await handleNotePost(req(form(id, 'x'.repeat(201))), db, apps, ORIGIN)).status, 400);
  assert.equal((await handleNotePost(req(form('1 OR 1', 'x')), db, apps, ORIGIN)).status, 400);
  assert.equal((await handleNotePost(req(form(999, 'x')), db, apps, ORIGIN)).status, 404);
  assert.equal(note(), null);
});

test('valid post saves and redirects', async () => {
  const { db, id, note } = setup();
  assert.deepEqual(await handleNotePost(req(form(id, ' Railway restart. ')), db, apps, ORIGIN), { status: 303, location: `/insights#outage-${id}` });
  assert.equal(note(), 'Railway restart.');
});
