// Outage notes: one plain sentence per outage, written on /insights (see insights-post.ts) and shown
// on the public page.
import type { DatabaseSync } from 'node:sqlite';
import type { App } from './config.ts';

export const cleanNote = (raw: string) => raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

// An empty note clears it. False when the outage doesn't exist or its app is no longer listed.
export function saveNote(db: DatabaseSync, apps: App[], id: number, note: string): boolean {
  const r = db
    .prepare('UPDATE incidents SET note = ? WHERE id = ? AND app IN (SELECT value FROM json_each(?))')
    .run(note || null, id, JSON.stringify(apps.map((a) => a.name)));
  return Number(r.changes) === 1;
}
