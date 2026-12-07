// Numbers from Lighthouse (lighthouse-analytics, on the same Pi). It answers /api/weekly and /api/daily only
// to local requests. Weekly usage feeds the digest, which leaves it out if Lighthouse is down. Daily visits
// feed the usage calls and experiments; a failed read is recorded so those wait for fresh numbers.
import { getJson } from './http.ts';

export type Usage = {
  app: string; name: string; visits: number; northStar: number; visitorActivation: number | null;
  memberActivation: number | null; activeMembers: number | null; agentCalls: number | null;
  change: { visits: number | null; northStar: number | null; agentCalls: number | null };
};

export async function getUsage(week: string, env: Record<string, string | undefined>, get = getJson): Promise<Usage[] | null> {
  try {
    const rows = await get(`${env.LIGHTHOUSE_URL ?? 'http://127.0.0.1:3100'}/api/weekly?week=${week}`, {}, 5000);
    return Array.isArray(rows) ? (rows as Usage[]) : null;
  } catch {
    return null;
  }
}

export type DayVisits = { day: string; visits: number };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Visits per app per finished UTC day, keyed by the app's name in apps.json. Throws when Lighthouse can't be read. */
export async function getDailyVisits(from: string, to: string, env: Record<string, string | undefined>, get = getJson): Promise<Map<string, DayVisits[]>> {
  const rows = await get(`${env.LIGHTHOUSE_URL ?? 'http://127.0.0.1:3100'}/api/daily?from=${from}&to=${to}`, {}, 10_000);
  const ok = (r: unknown): r is { app: string; day: string; visits: number } => {
    const x = r as { app?: unknown; day?: unknown; visits?: unknown } | null;
    return !!x && typeof x.app === 'string' && typeof x.day === 'string' && DAY.test(x.day) && Number.isInteger(x.visits) && (x.visits as number) >= 0;
  };
  if (!Array.isArray(rows) || !rows.every(ok)) throw new Error('Lighthouse: unexpected answer from /api/daily');
  const out = new Map<string, DayVisits[]>();
  for (const r of rows) out.set(r.app, [...(out.get(r.app) ?? []), { day: r.day, visits: r.visits }]);
  return out;
}

const pct = (c: number | null) => (c === null ? '' : ` (${c >= 0 ? '+' : '−'}${Math.round(Math.abs(c) * 100)}%)`);

export const usageLines = (rows: Usage[]): string[] =>
  rows.map((u) =>
    `${u.name}: ${u.visits.toLocaleString('en-US')} visits${pct(u.change.visits)}, North Star ${u.northStar.toLocaleString('en-US')}${pct(u.change.northStar)}` +
    `${u.agentCalls === null ? '' : `, ${u.agentCalls.toLocaleString('en-US')} agent calls${pct(u.change.agentCalls)}`}.`);
