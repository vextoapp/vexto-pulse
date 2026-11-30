// Outage alert emails: one when an outage opens, one when it closes. The checker calls sendAlerts after
// each run. A failed send leaves the outage unmarked, so the next run tries again; nothing here can
// change a check, an outage or uptime.
import type { DatabaseSync } from 'node:sqlite';
import type { App } from './config.ts';
import { postJson } from './http.ts';
import { esc, longDuration, plainError } from './render.ts';

export type AlertKind = 'down' | 'up';
export type AlertRow = {
  id: number;
  app: string;
  url: string;
  started_at: number;
  ended_at: number | null;
  duration_s: number | null;
  error: string | null;
};

const INSIGHTS_URL = 'https://status.vexto.app/insights';
const C = { ink: '#141716', sub: '#5f6763', line: '#e8ebe9', major: '#d4432f', ok: '#1f9d61' };
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export function pendingAlerts(db: DatabaseSync, apps: App[], now: number): { down: AlertRow[]; up: AlertRow[] } {
  const urls = new Map(apps.map((a) => [a.name, a.url]));
  const rows = db
    .prepare(
      `SELECT i.id, i.app, i.started_at, i.ended_at, i.duration_s,
         (SELECT c.error FROM checks c WHERE c.app = i.app AND c.ok = 0
            AND c.ts BETWEEN i.started_at AND coalesce(i.ended_at, :now) ORDER BY c.ts DESC LIMIT 1) AS error
       FROM incidents i
       WHERE i.app IN (SELECT value FROM json_each(:apps))
         AND ((i.ended_at IS NULL AND i.open_alert_at IS NULL) OR (i.ended_at IS NOT NULL AND i.close_alert_at IS NULL))
       ORDER BY i.started_at, i.id`,
    )
    .all({ now, apps: JSON.stringify([...urls.keys()]) })
    .map((r) => ({ ...(r as Omit<AlertRow, 'url'>), url: urls.get(r.app as string)! }));
  return { down: rows.filter((r) => r.ended_at == null), up: rows.filter((r) => r.ended_at != null) };
}

const when = (ms: number) =>
  new Date(ms).toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

function subject(kind: AlertKind, rows: AlertRow[]): string {
  if (kind === 'up') {
    return rows.length === 1 ? `${rows[0].app} is back up after ${longDuration(rows[0].duration_s ?? 0)}` : `${rows.length} apps are back up`;
  }
  if (rows.length === 1) return `${rows[0].app} is down`;
  if (rows.length === 2) return `${rows[0].app} and ${rows[1].app} are down`;
  return `${rows.length} apps are down`;
}

function line(kind: AlertKind, r: AlertRow): string {
  const error = plainError(r.error);
  return kind === 'down'
    ? `${r.app} has been down since ${when(r.started_at)} (${error}).`
    : `${r.app} was down from ${when(r.started_at)} to ${when(r.ended_at!)}, ${longDuration(r.duration_s ?? 0)} (${error}).`;
}

export function alertEmail(kind: AlertKind, rows: AlertRow[], insightsUrl: string): { subject: string; html: string; text: string } {
  const subj = subject(kind, rows);
  const action = kind === 'down' ? 'See it on Pulse' : 'Add a note for the status page';
  const text = [
    subj,
    '',
    ...rows.flatMap((r) => [line(kind, r), `  App: ${r.url}`, `  ${action}: ${insightsUrl}#outage-${r.id}`, '']),
  ].join('\n');

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:24px 12px;background:#f6f7f6;font-family:${FONT};color:${C.ink}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border:1px solid ${C.line};border-radius:12px">
<tr><td style="padding:28px 28px 8px">
  <p style="margin:0 0 16px;font-size:13px;color:${kind === 'down' ? C.major : C.ok}">Vexto Pulse ${kind === 'down' ? 'outage' : 'recovery'}</p>
  <h1 style="margin:0;font-size:24px;line-height:1.25;font-weight:600">${esc(subj)}</h1>
</td></tr>
${rows
  .map(
    (r) => `<tr><td style="padding:20px 28px 0">
  <p style="margin:0 0 8px;font-size:15px;line-height:1.5">${esc(line(kind, r))}</p>
  <p style="margin:0;font-size:14px"><a href="${esc(r.url)}" style="color:${C.sub}">${esc(r.url)}</a> · <a href="${esc(`${insightsUrl}#outage-${r.id}`)}" style="color:${C.ink}">${action}</a></p>
</td></tr>`,
  )
  .join('')}
<tr><td style="padding:0 28px 28px">&nbsp;</td></tr>
</table></td></tr></table></body></html>`;
  return { subject: subj, html, text };
}

export function markAlerted(db: DatabaseSync, kind: AlertKind, ids: number[], ts: number): void {
  const q = db.prepare(
    kind === 'down'
      ? 'UPDATE incidents SET open_alert_at = :ts WHERE id = :id'
      : 'UPDATE incidents SET close_alert_at = :ts, open_alert_at = coalesce(open_alert_at, :ts) WHERE id = :id',
  );
  for (const id of ids) q.run({ ts, id });
}

// Returns log lines. One email per kind per run, listing every outage of that kind.
export async function sendAlerts(
  db: DatabaseSync,
  apps: App[],
  env: Record<string, string | undefined>,
  now: number,
  post = postJson,
): Promise<string[]> {
  const pending = pendingAlerts(db, apps, now);
  const kinds = (['down', 'up'] as const).filter((k) => pending[k].length);
  if (!kinds.length) return [];
  if (!env.RESEND_API_KEY || !env.DIGEST_TO) return ['Alerts: not emailed (no RESEND_API_KEY/DIGEST_TO)'];

  const lines: string[] = [];
  for (const kind of kinds) {
    const rows = pending[kind];
    const ids = rows.map((r) => r.id).sort((a, b) => a - b);
    const email = alertEmail(kind, rows, INSIGHTS_URL);
    try {
      await post(
        `${env.RESEND_BASE ?? 'https://api.resend.com'}/emails`,
        { from: env.DIGEST_FROM || 'Vexto Pulse <pulse@vexto.app>', to: [env.DIGEST_TO], subject: email.subject, html: email.html, text: email.text },
        { authorization: `Bearer ${env.RESEND_API_KEY}`, 'idempotency-key': `pulse-${kind}-${ids.join('-')}` },
        15_000,
      );
      markAlerted(db, kind, ids, now);
      lines.push(`Alerts: ${kind} sent (${email.subject})`);
    } catch (err) {
      lines.push(`Alerts: ${kind} not sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return lines;
}
