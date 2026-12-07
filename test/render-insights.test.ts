import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderInsights, type WeekView } from '../src/render-insights.ts';
import type { InsightRow, OutageRow } from '../src/insights-model.ts';
import type { Digest, Issue } from '../src/digest-model.ts';
import type { AppUsage, Usage } from '../src/usage.ts';
import type { ExperimentView, Metric } from '../src/experiments.ts';

const NOW = Date.parse('2026-11-26T12:00:00Z');
const good = { performance: 95, accessibility: 95, best_practices: 100, seo: 100 };
const row = (over: Partial<InsightRow>): InsightRow => ({
  name: 'A', url: 'https://a.vexto.app', uptime_30d: 100, tls_days: 60,
  scores: good, previous: null, pagespeed_at: NOW, pagespeed_error: null,
  errors_7d: 0, errors_prev_7d: 0, reasons: [], ...over,
});
const a11y = (app: string, v: number): Issue => ({ rule: 5, app, metric: 'accessibility', value: v, size: 90 - v, text: `${app}'s accessibility score is ${v}.` });
const digest = (over: Partial<Digest> = {}): Digest => ({
  week: '2026-11-23', label: '23–29 Nov', verdict: 'A good week', issues_count: 0, uptime: 99.7, outages: 0, errors: 0,
  revisit: null, focus: null, also: [], quick_win: null, changes: [], attention: [],
  trend: [{ key: '2026-11-23', label: '23–29 Nov', uptime: 99.7, errors: 0 }], ...over,
});
const view = (latest: Digest | null, over: Partial<WeekView> = {}): WeekView => ({
  latest, shown: latest, weeks: latest ? [{ key: latest.week, label: latest.label }] : [], selected: latest?.week ?? null, sendError: null, ...over,
});
const noUsage = (n: number): Usage => ({ total: n, reporting: 0, ready: 0, paused: null, apps: [], requests: [] });
const page = (rows: InsightRow[], w: WeekView, usage = noUsage(rows.length), outages: OutageRow[] = [], experiments: ExperimentView[] = [], offered: Record<string, Metric[]> = {}) =>
  renderInsights({ generated_at: NOW, rows, usage, outages, experiments, offered }, w);
const eclipsend = row({ name: 'EclipSend', url: 'https://eclipsend.vexto.app', scores: { ...good, accessibility: 84 } });
const focusWeek = digest({ focus: a11y('EclipSend', 84), attention: [a11y('EclipSend', 84)] });

test('escapes app names and step text', () => {
  const html = page([row({ name: "Lenny's <b>", reasons: ['<i>bad</i>'] })], view(null));
  assert.match(html, /Lenny&#39;s &lt;b&gt;/);
  assert.match(html, /&lt;i&gt;bad&lt;\/i&gt;/);
  assert.doesNotMatch(html, /<b>|<i>bad/);
});

test('the headline names the focus on a clean week', () => {
  const html = page([eclipsend, row({ name: 'B' })], view(focusWeek));
  assert.match(html, /<h1>All 2 apps stayed up\. This week, raise EclipSend&#39;s accessibility from 84 to 90\.<\/h1>/);
  assert.match(html, /Nothing broke, so there&#39;s no fire to put out\./);
  assert.match(html, /Your week, 23–29 Nov/);
});

test('the headline counts outages on a bad week', () => {
  const out: Issue = { rule: 1, app: 'EclipSend', metric: 'outage', value: 3_600_000, size: 3_600_000, text: 'EclipSend was down for 1 hour.' };
  const html = page([eclipsend], view(digest({ outages: 2, focus: out, attention: [out] })));
  assert.match(html, /<h1>2 outages this week\. This week, find out why EclipSend went down\.<\/h1>/);
  assert.match(html, /Something broke this week\./);
});

test('a week with nothing to fix says so', () => {
  const html = page([row({})], view(digest()));
  assert.match(html, /<h1>All 1 app stayed up\. Nothing to fix this week\.<\/h1>/);
  assert.match(html, /A good week to ship something\./);
  assert.doesNotMatch(html, /Do this first/);
});

test('Do this first shows the guide steps and done line', () => {
  const html = page([eclipsend], view({ ...focusWeek, also: [a11y('Forked', 87)] }));
  assert.match(html, /Do this first/);
  assert.match(html, /<li>Open eclipsend\.vexto\.app in Chrome/);
  assert.match(html, /<b>Done when<\/b> next week&#39;s PageSpeed run shows 90 or more/);
  assert.match(html, /After that: Forked&#39;s accessibility score is 87\./);
});

test('without a digest there is no focus card and apps are still grouped', () => {
  const html = page([row({ name: 'A', reasons: ['Accessibility 84'] }), row({ name: 'B' })], view(null));
  assert.doesNotMatch(html, /Do this first/);
  assert.match(html, /<h1>Your first weekly summary arrives Monday at 7 am\.<\/h1>/);
  assert.match(html, /class="nm">A<small>Accessibility 84/);
  assert.match(html, /class="nm">B<small>/);
});

test('an older week changes only How the week went', () => {
  const older = digest({ week: '2026-11-16', label: '16–22 Nov', focus: a11y('B', 80), attention: [a11y('B', 80)] });
  const html = page([eclipsend, row({ name: 'B' })], view(focusWeek, { shown: older, selected: '2026-11-16', weeks: [{ key: '2026-11-23', label: '23–29 Nov' }, { key: '2026-11-16', label: '16–22 Nov' }] }));
  assert.match(html, /<h3>Raise EclipSend&#39;s accessibility from 84 to 90<\/h3>/);
  assert.match(html, /Your week, 23–29 Nov/);
  assert.doesNotMatch(html, /class="nm">B<small>B&#39;s accessibility/);
  assert.match(html, /<option value="2026-11-16" selected>/);
});

test('every app appears once, in group order', () => {
  const html = page([row({ name: 'Ok' }), row({ name: 'NoSentry', errors_7d: null }), eclipsend], view(focusWeek));
  const at = (n: string) => html.indexOf(`class="nm">${n}<small>`);
  assert.ok(at('EclipSend') > 0 && at('EclipSend') < at('NoSentry') && at('NoSentry') < at('Ok'));
  for (const n of ['Ok', 'NoSentry', 'EclipSend']) assert.equal(html.split(`class="nm">${n}<small>`).length, 2, n);
  assert.match(html, /Your focus this week: EclipSend&#39;s accessibility score is 84\./);
});

test('missing scores show a dash and a note', () => {
  const html = page([row({ scores: null, uptime_30d: null })], view(null));
  assert.match(html, /Speed <b class="n">–<\/b>/);
  assert.match(html, /Up <b class="n">–<\/b>/);
  assert.match(html, /PageSpeed hasn&#39;t run yet/);
});

const DAY = 86_400_000;
const use = (app: string, over: Partial<AppUsage> = {}): AppUsage => ({ app, state: 'ready', visits28: 0, committed_at: null, commit_note: 'no repo linked', call: null, ...over });
const usage = (apps: AppUsage[], over: Partial<Usage> = {}): Usage => ({
  total: 26, reporting: apps.filter((a) => a.state !== 'none').length, ready: apps.filter((a) => a.state === 'ready').length, paused: null, apps, requests: [], ...over,
});

test('the usage card without ready apps keeps the honest placeholder', () => {
  const u = usage([use('A', { state: 'collecting' }), use('B', { state: 'collecting' }), use('C', { state: 'stopped' }), use('D', { state: 'none' })]);
  const html = page([row({})], view(null), u);
  assert.match(html, /3 of 26 apps reporting visits\. Calls start once an app has 4 weeks of visits\./);
  assert.match(html, /class="fill" style="width:12%"/);
  assert.doesNotMatch(html, /class="call"/);
});

test('the usage card shows calls in group order with numbers', () => {
  const u = usage([
    use('Mulch', { visits28: 12, call: 'retire' }),
    use('Kata', { visits28: 412, committed_at: NOW - 12 * DAY, call: 'grow' }),
    use('Basil', { visits28: 96, committed_at: NOW - 120 * DAY, call: 'keep' }),
    use('Luna', { visits28: 20 }),
    use('Gone', { state: 'none' }),
  ]);
  const html = page([row({})], view(null), u);
  const at = (s: string) => html.indexOf(s);
  assert.ok(at('<i class="bg-g"></i>Grow') > 0 && at('<i class="bg-g"></i>Grow') < at('Keep updating <span>') && at('Keep updating <span>') < at('Retire <span>'));
  assert.match(html, /<b>Kata<\/b> 412 visits in 4 weeks, last commit 12 days ago/);
  assert.match(html, /<b>Basil<\/b> 96 visits in 4 weeks, last commit 4 months ago/);
  assert.match(html, /<b>Mulch<\/b> 12 visits in 4 weeks, no repo linked/);
  assert.match(page([row({})], view(null), usage([use('Big', { visits28: 1200, call: 'grow' })])), /<b>Big<\/b> 1,200 visits/);
  assert.match(html, /1 more app has no call\. 1 isn’t reporting visits yet\./);
});

test('paused usage says the numbers are out of date and shows no calls', () => {
  const u = usage([use('Kata', { visits28: 412 })], { paused: { ok_at: NOW - 5 * DAY, error: 'HTTP 403' } });
  const html = page([row({})], view(null), u);
  assert.match(html, /Visit numbers are out of date/);
  assert.match(html, /Pulse last read Lighthouse/);
  assert.match(html, /HTTP 403\. Check that Lighthouse is running on the Pi \(systemctl status lighthouse-web\)\./);
  assert.doesNotMatch(html, /class="call"/);
});

test('before Lighthouse has ever been read, the card is the placeholder, not out of date', () => {
  const html = page([row({})], view(null), usage([use('A', { state: 'none' })], { paused: { ok_at: null, error: null } }));
  assert.match(html, /0 of 26 apps reporting visits/);
  assert.doesNotMatch(html, /out of date/);
});

test('stopped apps are named in the footer', () => {
  const u = usage([use('Kata', { visits28: 412, call: 'grow' }), use('Luna', { state: 'stopped' }), use('Mulch', { state: 'stopped' })]);
  assert.match(page([row({})], view(null), u), /2 stopped reporting, so check their analytics snippet: Luna, Mulch\./);
});

test('app names in the usage card are escaped', () => {
  const u = usage([use('<b>x', { visits28: 300, call: 'grow' }), use('<i>y', { state: 'stopped' })]);
  const html = page([row({})], view(null), u);
  assert.match(html, /<b>&lt;b&gt;x<\/b>/);
  assert.match(html, /&lt;i&gt;y/);
  assert.doesNotMatch(html, /<i>y/);
});

test('the page speaks to you, never as I', () => {
  assert.doesNotMatch(page([eclipsend], view(focusWeek)), /How I |I decide|I use this/);
});

test('links the icons and keeps the status page colours', () => {
  const html = page([row({})], view(null));
  assert.match(html, /rel="icon" href="\/favicon.svg"/);
  assert.match(html, /rel="manifest"/);
  assert.match(html, /content="#0f1110"/);
  assert.match(html, /--line:#e8ebe9/);
});

test('a focus app missing from apps.json hands the focus to the next current app', () => {
  const html = page([eclipsend], view(digest({ focus: a11y('Gone', 70), attention: [a11y('Gone', 70), a11y('EclipSend', 84)] })));
  assert.match(html, /This week, raise EclipSend&#39;s accessibility from 84 to 90\./);
  assert.match(html, /Nothing broke, so there&#39;s no fire/);
});

test('a summary with no data is treated as no summary yet', () => {
  const empty = digest({ verdict: 'Not enough data yet', uptime: null });
  const html = page([row({ name: 'A', reasons: ['Accessibility 84'] })], view(empty));
  assert.match(html, /<h1>Your first weekly summary arrives Monday at 7 am\.<\/h1>/);
  assert.match(html, /class="nm">A<small>Accessibility 84/);
  assert.match(html, /Not enough data yet/);
});

test('with only a removed app in the digest, the page says nothing to fix consistently', () => {
  const html = page([row({})], view(digest({ focus: a11y('Gone', 70), attention: [a11y('Gone', 70)] })));
  assert.match(html, /Nothing to fix this week\./);
  assert.match(html, /Nothing needs you this week\./);
});

test('a request-count app gets an information line, never a call', () => {
  const luna = [{ app: 'Luna', requests28: 2257, since: null }];
  const line = /Luna has no analytics, by design: 2,257 requests in 4 weeks\. Requests count every hit, including bots and page files, so read this as a rough level of traffic, not visits\./;
  assert.match(page([row({})], view(null), usage([use('A', { state: 'none' })], { requests: luna })), line);
  assert.match(page([row({})], view(null), usage([use('Kata', { visits28: 412, call: 'grow' })], { requests: luna })), line);
  assert.doesNotMatch(page([row({})], view(null), usage([], { requests: luna, paused: { ok_at: NOW - 5 * DAY, error: null } })), /Luna has no analytics/);
});

test('request-count app names are escaped', () => {
  assert.match(page([row({})], view(null), usage([], { requests: [{ app: '<b>L', requests28: 1, since: null }] })), /&lt;b&gt;L has no analytics, by design: 1 request in 4 weeks/);
});

test('a request-count app with under 4 weeks of data says since when', () => {
  const html = page([row({})], view(null), usage([], { requests: [{ app: 'Luna', requests28: 4400, since: '2026-11-28' }] }));
  assert.match(html, /Luna has no analytics, by design: 4,400 requests since 28 Nov\./);
});

test('the footer counts collecting apps on their own, not as having no call', () => {
  const u = usage([
    use('Kata', { visits28: 412, call: 'grow' }),
    use('Quiet', { visits28: 20 }),
    use('New1', { state: 'collecting', visits28: 30 }),
    use('New2', { state: 'collecting', visits28: 5 }),
  ]);
  const html = page([row({})], view(null), u);
  assert.match(html, /1 more app has no call\. 2 are still collecting their first 4 weeks of visits\./);
  const one = page([row({})], view(null), usage([use('Kata', { visits28: 412, call: 'grow' }), use('New1', { state: 'collecting' })]));
  assert.match(one, /1 is still collecting its first 4 weeks of visits\./);
  assert.doesNotMatch(one, /has no call/);
});

test('outages section has a form per outage', () => {
  const html = page([row({})], view(null), undefined, [
    { id: 4, app: 'Kata', started_at: NOW - 3_600_000, ended_at: null, duration_s: null, note: null },
    { id: 3, app: 'Cashew', started_at: NOW - 86_400_000, ended_at: NOW - 86_400_000 + 1_500_000, duration_s: 1500, note: 'a"b<c' },
  ]);
  assert.match(html, /id="outage-4"/);
  assert.match(html, /<form method="post" action="\/insights"/);
  assert.match(html, /<input type="hidden" name="id" value="3">/);
  assert.match(html, /name="note"[^>]*maxlength="200"/);
  assert.ok(html.includes('value="a&quot;b&lt;c"'));
  assert.match(html, /ongoing/);
  assert.match(html, /25 minutes/);
});

test('no outages says so', () => {
  assert.match(page([row({})], view(null)), /No outages in the last 30 days\./);
});

const exp = (over: Partial<ExperimentView> = {}): ExperimentView => ({
  id: 5, app: 'Kata', change: 'Moved to Railway', expect: 'Faster pages', metric: 'response', changed_on: '2026-11-20',
  verdict: null, before: { value: 2.4, n: 20 }, after: { value: 0.6, n: 5 }, verdict_on: '2026-12-19', created_at: 0, decided_at: null, ...over,
});

test('experiments section has an add form', () => {
  const html = page([row({})], view(null), undefined, [], [], { Kata: ['response', 'uptime', 'visits'], Luna: ['response'] });
  assert.match(html, /<section[^>]*id="experiments"/);
  assert.match(html, /<input type="hidden" name="form" value="experiment-add">/);
  assert.match(html, /<select[^>]*name="app"/);
  assert.match(html, /<option value="Kata" data-metrics="response uptime visits">/);
  assert.match(html, /<select[^>]*name="metric"/);
  assert.match(html, /name="change"[^>]*maxlength="120"/);
  assert.match(html, /name="expect"[^>]*maxlength="200"/);
  const sydney = new Date(NOW).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
  assert.ok(html.includes(`type="date" name="changed_on" value="${sydney}"`));
  assert.match(html, /name="changed_on"[^>]*min="\d{4}-\d{2}-\d{2}" max="\d{4}-\d{2}-\d{2}"/);
});

test('measuring rows can be deleted, decided rows cannot', () => {
  const html = page([row({})], view(null), undefined, [], [exp(), exp({ id: 6, verdict: 'worked', after: { value: 0.6, n: 28 } })], { Kata: ['response'] });
  assert.match(html, /id="experiment-5"[\s\S]*name="form" value="experiment-delete"/);
  const decided = html.slice(html.indexOf('id="experiment-6"'));
  assert.ok(!decided.slice(0, decided.indexOf('</li>')).includes('experiment-delete'));
  assert.match(html, /Measuring, verdict on 19 Dec 2026/);
  assert.match(html, />Worked</);
});

test('experiment text is escaped', () => {
  const html = page([row({})], view(null), undefined, [], [exp({ change: '<script>x</script>"' })], { Kata: ['response'] });
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;&quot;'));
  assert.ok(!html.includes('<script>x'));
});
