// POST /insights: the web server's only writes. An outage note (v4) or adding or deleting an
// experiment (v5). Cloudflare Access guards the path; the Origin check stops another site's page from
// posting with Mo's Access cookie. Every check runs before the body is read or anything is saved.
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { App } from './config.ts';
import { cleanNote, saveNote } from './notes.ts';
import { addExperiment, deleteExperiment } from './experiments.ts';

const MAX_NOTE = 200;
const MAX_BODY = 2048;
type Result = { status: number; location?: string };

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

const id = (raw: string | null) => (raw && /^\d+$/.test(raw) ? Number(raw) : null);

export async function handleInsightsPost(req: IncomingMessage, db: DatabaseSync, apps: App[], origin: string, now: number): Promise<Result> {
  if (req.headers.origin !== origin) return { status: 403 };
  if (!String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return { status: 400 };
  const body = await readBody(req);
  if (body == null) return { status: 413 };
  const f = new URLSearchParams(body);

  switch (f.get('form')) {
    case 'note': {
      const outage = id(f.get('id'));
      const note = cleanNote(f.get('note') ?? '');
      if (outage == null || note.length > MAX_NOTE) return { status: 400 };
      return saveNote(db, apps, outage, note) ? { status: 303, location: `/insights#outage-${outage}` } : { status: 404 };
    }
    case 'experiment-add': {
      const r = addExperiment(db, apps, now, {
        app: f.get('app') ?? '',
        metric: f.get('metric') ?? '',
        change: cleanNote(f.get('change') ?? ''),
        expect: cleanNote(f.get('expect') ?? ''),
        changed_on: f.get('changed_on') ?? '',
      });
      return typeof r === 'number' ? { status: 303, location: `/insights#experiment-${r}` } : r;
    }
    case 'experiment-delete': {
      const e = id(f.get('id'));
      if (e == null) return { status: 400 };
      return deleteExperiment(db, e) ? { status: 303, location: '/insights#experiments' } : { status: 404 };
    }
    default:
      return { status: 400 };
  }
}
