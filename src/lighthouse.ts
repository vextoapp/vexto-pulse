// Usage numbers from Lighthouse (lighthouse-analytics, on the same Pi), for the weekly digest.
// Lighthouse answers /api/weekly only to local requests. If it's down, the digest just leaves usage out.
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

const pct = (c: number | null) => (c === null ? '' : ` (${c >= 0 ? '+' : '−'}${Math.round(Math.abs(c) * 100)}%)`);

export const usageLines = (rows: Usage[]): string[] =>
  rows.map((u) =>
    `${u.name}: ${u.visits.toLocaleString('en-US')} visits${pct(u.change.visits)}, North Star ${u.northStar.toLocaleString('en-US')}${pct(u.change.northStar)}` +
    `${u.agentCalls === null ? '' : `, ${u.agentCalls.toLocaleString('en-US')} agent calls${pct(u.change.agentCalls)}`}.`);
