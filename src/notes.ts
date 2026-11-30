// Outage notes: one plain sentence per outage, written on /insights and shown on the public page.
// POST /insights is the web server's only write. Cloudflare Access guards the path; the Origin check
// stops another site's page from posting with Mo's Access cookie.
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { App } from './config.ts';

const MAX_NOTE = 200;
const MAX_BODY = 2048;

export const cleanNote = (raw: string) => raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

// An empty note clears it. False when the outage doesn't exist or its app is no longer listed.
export function saveNote(db: DatabaseSync, apps: App[], id: number, note: string): boolean {
  const r = db
    .prepare('UPDATE incidents SET note = ? WHERE id = ? AND app IN (SELECT value FROM json_each(?))')
    .run(note || null, id, JSON.stringify(apps.map((a) => a.name)));
  return Number(r.changes) === 1;
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_BODY) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function handleNotePost(
  req: IncomingMessage,
  db: DatabaseSync,
  apps: App[],
  origin: string,
): Promise<{ status: number; location?: string }> {
  if (req.headers.origin !== origin) return { status: 403 };
  if (!String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return { status: 400 };
  const body = await readBody(req);
  if (body == null) return { status: 413 };
  const form = new URLSearchParams(body);
  const id = form.get('id') ?? '';
  if (!/^\d+$/.test(id)) return { status: 400 };
  const note = cleanNote(form.get('note') ?? '');
  if (note.length > MAX_NOTE) return { status: 400 };
  if (!saveNote(db, apps, Number(id), note)) return { status: 404 };
  return { status: 303, location: `/insights#outage-${id}` };
}
