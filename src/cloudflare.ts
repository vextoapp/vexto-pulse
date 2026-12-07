// Cloudflare: edge request counts per UTC day, for apps with no analytics by design (`requests: true`).
// The token travels in a header, never in the URL.
import { getJson, postJson } from './http.ts';

// Hosts are lower-cased with any trailing dot removed, so they match apps.json however they're written.
export const normalHost = (host: string) => host.toLowerCase().replace(/\.$/, '');

// Edge request counts for one host, for apps with no analytics by design. Every hit counts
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
    const day = r.dimensions?.date;
    if (day) days.set(day, (days.get(day) ?? 0) + (r.count ?? 0));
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
