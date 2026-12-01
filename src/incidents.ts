// An incident is 2+ consecutive failed checks. It ends at the first successful check, or at the last
// failure before a gap if the success comes after one.
// Checks run every 5 minutes; two checks further apart than MAX_GAP_MS (the Pi was off, or Pulse
// was offline) aren't consecutive, so an outage is never backdated across time nobody watched.
export const MAX_GAP_MS = 10 * 60_000;

export type CheckPoint = { ts: number; ok: boolean };
export type OpenIncident = { id: number; started_at: number };

export type IncidentAction =
  | { type: 'none' }
  | { type: 'open'; started_at: number }
  | { type: 'close'; id: number; ended_at: number; duration_s: number };

/** `recent` holds an app's latest checks, oldest first (the last two are enough). */
export function decideIncident(recent: CheckPoint[], open: OpenIncident | null): IncidentAction {
  const last = recent.at(-1);
  if (!last) return { type: 'none' };

  const prev = recent.at(-2);
  if (open) {
    if (!last.ok) return { type: 'none' };
    // After a gap, end at the last failure Pulse saw rather than counting time nobody watched.
    const ended_at = prev && last.ts - prev.ts > MAX_GAP_MS ? prev.ts : last.ts;
    return {
      type: 'close',
      id: open.id,
      ended_at,
      duration_s: Math.round((ended_at - open.started_at) / 1000),
    };
  }

  if (!last.ok && prev && !prev.ok && last.ts - prev.ts <= MAX_GAP_MS) return { type: 'open', started_at: prev.ts };
  return { type: 'none' };
}
