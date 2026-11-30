// Cloudflare Web Analytics: visits per site hostname per UTC day, from the GraphQL Analytics API.
// The token (Account Analytics: Read) travels in a header, never in the URL.
import { getJson, postJson } from './http.ts';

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

// Edge request counts for one host, for apps with no Web Analytics by design. Every hit counts
// (pages, files, bots), so these are a rough level of traffic, never visits.
export type DayRequests = { day: string; requests: number };
export type Zone = { id: string; name: string };

const REQUESTS_QUERY = `query ($zone: String!, $host: String!, $from: Time!, $to: Time!) {
  viewer { zones(filter: { zoneTag: $zone }) {
    httpRequestsAdaptiveGroups(limit: 100, filter: { datetime_geq: $from, datetime_lt: $to, clientRequestHTTPHost: $host }) {
      count
      dimensions { date }
    }
  } }
}`;

export function parseZones(json: unknown): Zone[] {
  const { success, result, errors } = json as { success?: boolean; result?: Zone[] | null; errors?: { message?: string }[] };
  if (!success || !result) throw new Error(`Cloudflare zones: ${errors?.[0]?.message ?? 'request failed'}`);
  return result.map(({ id, name }) => ({ id, name }));
}

// The zone a host lives in: an exact match or the longest zone name it ends with.
export function zoneFor(host: string, zones: Zone[]): Zone | undefined {
  return zones
    .filter((z) => host === z.name || host.endsWith(`.${z.name}`))
    .sort((a, b) => b.name.length - a.name.length)[0];
}

export function parseRequests(json: unknown): DayRequests[] {
  type Res = { data?: { viewer?: { zones?: { httpRequestsAdaptiveGroups?: { count?: number; dimensions?: { date?: string } }[] }[] } } | null; errors?: { message?: string }[] | null };
  const { data, errors } = json as Res;
  if (errors?.length) throw new Error(`Cloudflare: ${errors[0].message ?? 'query failed'}`);
  const zone = data?.viewer?.zones?.[0];
  if (!zone) throw new Error('Cloudflare: zone not found');
  const days = new Map<string, number>();
  for (const r of zone.httpRequestsAdaptiveGroups ?? []) {
    if (r.dimensions?.date) days.set(r.dimensions.date, (days.get(r.dimensions.date) ?? 0) + (r.count ?? 0));
  }
  return [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, requests]) => ({ day, requests }));
}

export async function fetchZones(token: string): Promise<Zone[]> {
  return parseZones(await getJson('https://api.cloudflare.com/client/v4/zones?per_page=50', { authorization: `Bearer ${token}` }));
}

// from and to are UTC days, both included.
export async function fetchRequests(token: string, zone: string, host: string, from: string, to: string): Promise<DayRequests[]> {
  const end = new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString().replace('.000', '');
  const json = await postJson(
    'https://api.cloudflare.com/client/v4/graphql',
    { query: REQUESTS_QUERY, variables: { zone, host, from: `${from}T00:00:00Z`, to: end } },
    { authorization: `Bearer ${token}` },
  );
  return parseRequests(json);
}
