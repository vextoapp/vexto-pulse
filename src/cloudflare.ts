// Cloudflare Web Analytics: visits per site hostname per UTC day, from the GraphQL Analytics API.
// The token (Account Analytics: Read) travels in a header, never in the URL.
import { postJson } from './http.ts';

export type DayVisits = { day: string; visits: number };

const QUERY = `query ($account: String!, $from: Date!, $to: Date!) {
  viewer { accounts(filter: { accountTag: $account }) {
    rumPageloadEventsAdaptiveGroups(limit: 5000, filter: { date_geq: $from, date_leq: $to }) {
      sum { visits }
      dimensions { date requestHost siteTag }
    }
  } }
}`;

type Row = { sum?: { visits?: number }; dimensions?: { date?: string; requestHost?: string; siteTag?: string } };

// Web Analytics sites whose visits are ignored. stackmark.dev's older site may double-count until it's deleted.
const IGNORED_SITES = new Set(['16d0171d08f24a6299d7e4a801707e26']);
type Response = { data?: { viewer?: { accounts?: { rumPageloadEventsAdaptiveGroups?: Row[] }[] } } | null; errors?: { message?: string }[] | null };

// Hosts are lower-cased with any trailing dot removed, so they match apps.json however they're written.
export const normalHost = (host: string) => host.toLowerCase().replace(/\.$/, '');

export function parseVisits(json: unknown): Map<string, DayVisits[]> {
  const { data, errors } = json as Response;
  if (errors?.length) throw new Error(`Cloudflare: ${errors[0].message ?? 'query failed'}`);
  // A wrong account ID comes back as no accounts, not an error. Treat it as a failed read.
  const account = data?.viewer?.accounts?.[0];
  if (!account) throw new Error('Cloudflare: account not found (check CF_ACCOUNT_ID)');
  const byHost = new Map<string, Map<string, number>>();
  for (const r of account.rumPageloadEventsAdaptiveGroups ?? []) {
    const host = r.dimensions?.requestHost;
    const day = r.dimensions?.date;
    if (!host || !day || IGNORED_SITES.has(r.dimensions?.siteTag ?? '')) continue;
    const key = normalHost(host);
    const days = byHost.get(key) ?? new Map<string, number>();
    days.set(day, (days.get(day) ?? 0) + (r.sum?.visits ?? 0));
    byHost.set(key, days);
  }
  const out = new Map<string, DayVisits[]>();
  for (const [host, days] of byHost) {
    // Visits are sampled estimates; round so they fit the integer column.
    out.set(host, [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, visits]) => ({ day, visits: Math.round(visits) })));
  }
  return out;
}

export async function fetchVisits(token: string, account: string, from: string, to: string): Promise<Map<string, DayVisits[]>> {
  const json = await postJson(
    'https://api.cloudflare.com/client/v4/graphql',
    { query: QUERY, variables: { account, from, to } },
    { authorization: `Bearer ${token}` },
  );
  return parseVisits(json);
}
