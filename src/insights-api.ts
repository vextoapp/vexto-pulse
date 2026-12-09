// GET /api/insights: the data behind the private /insights page, as JSON, for Mo's own agent.
// Same numbers the page shows; nothing new is computed. Cloudflare Access guards it with a service token.
import type { DatabaseSync } from 'node:sqlite';
import type { App } from './config.ts';
import { type Issue, getStored, listWeeks } from './digest-model.ts';
import { type InsightRow, type OutageRow, getInsights } from './insights-model.ts';
import { type Group, nextSteps, pageFocus } from './next-step.ts';
import type { Usage } from './usage.ts';

export type InsightsJson = {
  generated_at: number;
  week: string | null;
  focus: Issue | null;
  steps: { app: string; group: Group; step: string; focus: boolean; notes: string[] }[];
  rows: (InsightRow & { repo: string | null })[]; // repo: GitHub repo under vextoapp, null when none is linked
  usage: Usage;
  outages: OutageRow[];
};

export function insightsJson(db: DatabaseSync, apps: App[], now = Date.now()): InsightsJson {
  const { generated_at, rows, usage, outages } = getInsights(db, apps, now);
  const key = listWeeks(db)[0]?.key ?? null;
  const stored = key ? getStored(db, key)!.digest : null;
  // As on the page: a week with no checks says nothing about the apps, so it doesn't drive focus or steps.
  const latest = stored?.uptime != null ? stored : null;
  return {
    generated_at,
    week: key,
    focus: pageFocus(rows, latest),
    steps: nextSteps(rows, latest).map((s) => ({ app: s.row.name, group: s.group, step: s.step, focus: s.focus, notes: s.notes })),
    rows: rows.map((r) => ({ ...r, repo: apps.find((a) => a.name === r.name)?.repo ?? null })),
    usage,
    outages,
  };
}
