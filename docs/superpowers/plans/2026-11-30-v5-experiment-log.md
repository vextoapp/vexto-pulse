# v5 Experiment Log Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mo records experiments on `/insights`. Each one is public at once on `/experiments`, and the
nightly insights job locks a verdict about 4 weeks after the change.

**Architecture:**
- `src/experiments.ts` holds the metrics, window values, verdict rules and locking. All of it is pure
  or database-only, so it's unit-tested without the network.
- `POST /insights` becomes one dispatcher for the note and experiment forms, keeping the v4 security checks.
- Two renderers: the private section on `/insights`, and a public page that reuses the status page's tokens.

**Tech Stack:** Node 26, erasable TypeScript, `node:sqlite`, `node:http`, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-30-v5-experiment-log-design.md`

## Global Constraints
- No runtime dependencies, no `fetch()`, erasable-only TypeScript.
- Epoch ms timestamps. Windows and `changed_on` are UTC days (`YYYY-MM-DD`).
- Text limits: `change` ≤ 120 and `expect` ≤ 200 characters after `cleanNote()`. Everything rendered goes through `esc()`.
- **Thresholds** (constants at the top of `src/experiments.ts`):
  - response 20%;
  - uptime 0.5 points;
  - PageSpeed 10 points;
  - errors 30% and 5 over 4 weeks;
  - visits 20% and 10 over 4 weeks.
- **Minimums:** 14 days, or 2 PageSpeed runs. Decided on change day + 29. Waits up to 7 more days.
- The change day can be at most 7 days back.
- POSTs keep the v4 checks: exact raw path `/insights`, `Origin` equal to `PULSE_ORIGIN ?? 'https://status.vexto.app'`, form-encoded body, at most 2048 bytes.

## Review Focus
1. **Mo enters today's Sydney date in the Sydney morning**, when the UTC day is still yesterday. It must be accepted, not rejected as "future". Task 3 pins this with `today in Sydney is accepted when UTC is a day behind`.
2. **The Cloudflare step failed on the due night** for a visits experiment. The verdict waits rather than locking from missing rows. Task 2 pins this with `visits waits while Cloudflare failed today`.
3. **A decided experiment is posted for deletion**, for example from a stale page. Refused, and the row is unchanged. Task 3 pins this with `deleting a decided experiment is refused`.
4. **Experiment text with `<script>` or quotes** shows as text on both pages. Task 4 and Task 5 each have an escaping test.
5. **A metric not offered for that app**, such as visits for Luna, is posted directly. Rejected with 400. Task 3 pins this with `metric not offered for the app is rejected`.

---

### Task 1: Metrics, window values and the verdict rule

**Files:**
- Create: `src/experiments.ts`
- Modify: `src/db.ts` (add `CREATE TABLE IF NOT EXISTS experiments` to the schema block, columns exactly as in the spec)
- Create: `test/experiments.test.ts`

**Interfaces:**
- Produces:
  - `type Metric = 'response' | 'uptime' | 'performance' | 'accessibility' | 'best_practices' | 'seo' | 'errors' | 'visits'`
  - `METRICS: Record<Metric, { label: string; better: 'lower' | 'higher' }>`. Labels, in this order: 'Response time', 'Uptime', 'PageSpeed performance', 'PageSpeed accessibility', 'PageSpeed best practices', 'PageSpeed SEO', 'Errors', 'Visits'.
  - `type Verdict = 'worked' | 'no_change' | 'worse' | 'not_enough_before' | 'not_enough_after'`
  - `type Side = { value: number | null; n: number }`
  - `offeredMetrics(db: DatabaseSync, app: App): Metric[]`
    - Always: response, uptime and the four PageSpeed scores.
    - `errors` when any `sentry_daily` row exists for the app.
    - `visits` unless `app.requests`.
  - `windowValue(db: DatabaseSync, app: string, metric: Metric, from: string, to: string): Side`, with both days included. Per metric:
    - **response:** rollup days with `checks > 0` and `avg_ms` not null. The value is `sum(avg_ms * checks) / sum(checks) / 1000`, in seconds.
    - **uptime:** rollup days with `checks > 0`. The value is `100 * sum(ok_checks) / sum(checks)`.
    - **PageSpeed scores:** successful runs (`error IS NULL`, score not null) with `ts` in `[from 00:00Z, to+1 00:00Z)`. `n` is the run count and the value is the mean.
    - **errors:** `sentry_daily` rows in the window. `n` is the row count and the value is `sum / n * 7`.
    - **visits:** the counted days run from `max(from, first visits day ever)` to `to`. `n` is that day count (0 if the first day is after `to`), and the value is `sum / n * 7`.
    - The value is `null` when `n` is 0.
  - `windows(changedOn: string): { before: [string, string]; after: [string, string] }`: before is changed_on − 28 … − 1, after is + 1 … + 28.
  - `decide(metric: Metric, before: Side, after: Side): Verdict`

- [ ] **Step 1: Write the failing tests** in `test/experiments.test.ts`:
  - `windows leave out the change day`: `windows('2026-12-10')` gives `{ before: ['2026-11-12','2026-12-09'], after: ['2026-12-11','2027-01-07'] }`.
  - `response is a check-weighted mean in seconds, skipping days where every check failed`:
    - Rollups `(checks 100, avg_ms 1000)`, `(300, 2000)` and `(50, null)`.
    - Gives `{ value: 1.75, n: 2 }`.
  - `uptime counts all checked days`: `(100 checks, 99 ok)` and `(100, 100)` give `{ value: 99.5, n: 2 }`.
  - `PageSpeed averages successful runs only`: runs with performance 60, 80 and an errored run give `{ value: 70, n: 2 }`.
  - `errors and visits are weekly rates`:
    - errors over 14 rows totalling 28 give `{ value: 14, n: 14 }`;
    - visits whose first-ever row is on the 4th day of a 10-day window give `n: 7`, with the rate taken over 7 days.
  - `offered metrics`:
    - an app with `requests: true` has no `visits`;
    - an app without Sentry rows has no `errors`;
    - both always have `response`.
  - Verdict rules:
    - `decide needs 14 days or 2 PageSpeed runs`:
      - before `n: 13` gives `not_enough_before`;
      - before 14 and after 3 gives `not_enough_after`;
      - performance with before `n: 2` and after `n: 2` is decided.
    - `response 20%`: 2.0 → 1.6 s is `worked`; 2.0 → 1.7 is `no_change`; 2.0 → 2.4 is `worse`.
    - `uptime 0.5 points`: 99.0 → 99.5 is `worked`; 99.0 → 99.4 is `no_change`.
    - `pagespeed 10 points`: 70 → 80 is `worked`; 70 → 79 is `no_change`; 80 → 70 is `worse`.
    - `errors need 30% and 5 over 4 weeks`:
      - weekly 10 → 6 is `worked` (40%, 16 over 4 weeks);
      - 2 → 1 is `no_change` (50%, but only 4);
      - 0 → 2 is `worse` (before is 0, so only the floor applies: 8 ≥ 5).
    - `visits need 20% and 10 over 4 weeks`:
      - 10 → 13 is `worked` (30%, 12);
      - 100 → 110 is `no_change` (10%);
      - 0 → 3 is `worked` (12 ≥ 10).

- [ ] **Step 2: Run** `node --disable-warning=ExperimentalWarning --test test/experiments.test.ts`. Expected: FAIL (the module is missing).

- [ ] **Step 3: Implement it.** In `decide`:
  - Check the minimums first (before, then after).
  - For response, errors and visits, the relative change is `(after - before) / before`, with before 0 meaning the percentage test passes.
  - Uptime and PageSpeed use the absolute difference.
  - The errors and visits floors compare `abs(after - before) * 4`.
  - Map improvement in the `better` direction to `worked`, the opposite to `worse`, and anything else to `no_change`.

- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git add src/experiments.ts src/db.ts test/experiments.test.ts && git commit -m "Experiments: metrics, windows and the verdict rule (v5)"`

---

### Task 2: Locking verdicts in the insights job

**Files:**
- Modify: `src/experiments.ts`
- Modify: `src/insights.ts` (a new "Experiments" step after PageSpeed, inside the outer `try`, with its own try/catch)
- Test: `test/experiments.test.ts`

**Interfaces:**
- Consumes: `windows`, `windowValue` and `decide` from Task 1; the `job_runs` table (source `'cloudflare'`) from `src/usage.ts`.
- Produces: `decideDue(db: DatabaseSync, now: number): number`. It returns how many it locked.
  - It handles experiments with `verdict IS NULL` and `utcDay(now) >= changed_on + 29 days`.
  - It **waits** while `utcDay(now) < changed_on + 36 days` (that is, + 29 + 7) and either:
    - after `n` is under the minimum, or
    - the metric is `visits` and the Cloudflare `job_runs` row doesn't have `error IS NULL` and `utcDay(ok_at) === utcDay(now)`.
  - Otherwise it writes the verdict, `before_value`, `after_value`, `before_n`, `after_n` and `decided_at = now` with `UPDATE … WHERE id = ? AND verdict IS NULL`.

- [ ] **Step 1: Write the failing tests:**
  - `not decided before day 29`: changed_on D with full data gives 0 on D+28 and 1 on D+29. The row then has its verdict and values set.
  - `a locked verdict never changes`: after locking, add data that would flip it and run again. It returns 0 and the row is unchanged.
  - `visits waits while Cloudflare failed today`:
    - with a `job_runs` error today and full visits data, the result on D+29 is 0;
    - after `recordRun(db,'cloudflare',now,null)` it's 1.
  - `a short after side waits, then locks after 7 days`: after `n: 10` gives 0 on D+29 and 1 on D+36, with `not_enough_after`.

- [ ] **Step 2: Run** the test file. Expected: FAIL.

- [ ] **Step 3: Implement `decideDue`.** In `insights.ts`, add `console.log(\`Experiments: decided ${n}\`)`, and on error `Experiments: failed: <message>`.

- [ ] **Step 4: Run** the test file, then `npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git add src/experiments.ts src/insights.ts test/experiments.test.ts && git commit -m "Insights job locks experiment verdicts (v5)"`

---

### Task 3: One POST dispatcher for notes and experiments

**Files:**
- Create: `src/insights-post.ts`
- Modify: `src/notes.ts` (remove `handleNotePost` and `readBody`; keep `cleanNote` and `saveNote`)
- Modify: `src/experiments.ts` (`addExperiment` and `deleteExperiment`)
- Modify: `src/server.ts` (call `handleInsightsPost(req, db, apps, ORIGIN, Date.now())`)
- Modify: `src/render-insights.ts` (add `<input type="hidden" name="form" value="note">` to each note form)
- Test: move the `handleNotePost` tests from `test/notes.test.ts` to `test/insights-post.test.ts`, posting `form=note`. Then add the new tests below.

**Interfaces:**
- Consumes: `cleanNote` and `saveNote` from `src/notes.ts`; `offeredMetrics` from Task 1.
- Produces:
  - `handleInsightsPost(req: IncomingMessage, db: DatabaseSync, apps: App[], origin: string, now: number): Promise<{ status: number; location?: string }>`
    - The same checks and order as v4, all before reading the body: origin 403, content type 400, body over 2048 bytes 413.
    - Then it dispatches on the `form` field. A missing or unknown value is 400.
  - `addExperiment(db, apps, now, input: { app: string; metric: string; change: string; expect: string; changed_on: string }): number | { status: number }`
    - Returns the new id, or an error status:
      - 404 for an app not in `apps`;
      - 400 for a metric not in `offeredMetrics`, an empty or over-length `change`/`expect` after cleaning, or a day outside `[utcDay(now) − 7 days, utcDay(now) + 1 day]` or not a real date.
    - The +1 day exists because Sydney is ahead of UTC.
  - `deleteExperiment(db, id: number): boolean`: only deletes when `verdict IS NULL`.
  - Redirects: note → `/insights#outage-<id>`; experiment add → `/insights#experiment-<id>`; delete → `/insights#experiments`.

- [ ] **Step 1: Write the failing tests** in `test/insights-post.test.ts`. Keep the v4 cases (origin, content type, 413, 404, 303) with `form=note`, and add:
  - `missing or unknown form is 400`.
  - `adding an experiment saves it and redirects`: returns 303 to `/insights#experiment-<id>`, and the row has the cleaned text and `verdict` null.
  - `metric not offered for the app is rejected`: `visits` for an app with `requests: true` gives 400.
  - `change day rules`:
    - 8 days back gives 400; 7 days back gives 303;
    - `2026-02-30` gives 400;
    - two days ahead gives 400.
  - `today in Sydney is accepted when UTC is a day behind`: `now` = 2026-12-01T20:00Z (07:00 on 2 Dec in Sydney) with `changed_on=2026-12-02` gives 303.
  - `deleting a measuring experiment works; deleting a decided experiment is refused`: 303 then the row is gone; a decided row gives 404 and still exists.
  - `text limits`: `change` of 121 characters gives 400; `expect` of 201 gives 400.

- [ ] **Step 2: Run** `node --disable-warning=ExperimentalWarning --test test/insights-post.test.ts test/notes.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement it**, and update `server.ts` to the new handler. The raw-path condition `req.url === '/insights'` stays unchanged.

- [ ] **Step 4: Run** the same command, then `npm test` and `npx tsc --noEmit`. Expected: PASS.

- [ ] **Step 5: Commit** `git add src/insights-post.ts src/notes.ts src/experiments.ts src/server.ts src/render-insights.ts test/insights-post.test.ts test/notes.test.ts && git commit -m "POST /insights handles notes and experiments (v5)"`

---

### Task 4: Experiments on /insights

**Files:**
- Modify: `src/experiments.ts` (`listExperiments`)
- Modify: `src/insights-model.ts` (`Insights.experiments` and `Insights.offered`)
- Modify: `src/render-insights.ts` (`experimentsSection`, after `outagesSection`)
- Test: `test/render-insights.test.ts`, `test/experiments.test.ts`

**Interfaces:**
- Produces:
  - `type ExperimentView = { id: number; app: string; change: string; expect: string; metric: Metric; changed_on: string; verdict: Verdict | null; before: Side; after: Side; verdict_on: string }`
    - Decided rows use the stored values.
    - Measuring rows use live `windowValue`, with the after window cut off at yesterday.
    - `verdict_on` is changed_on + 29 days.
  - `listExperiments(db: DatabaseSync, now: number): ExperimentView[]`, newest `changed_on` first, then id.
  - `Insights.experiments: ExperimentView[]` and `Insights.offered: Record<string, Metric[]>` (keyed by app name).

- [ ] **Step 1: Write the failing tests:**
  - `listExperiments shows stored values for decided and live values for measuring`.
  - `render-insights.test.ts`:
    - `experiments section has an add form`:
      - a `section` with `id="experiments"`;
      - `<input type="hidden" name="form" value="experiment-add">`;
      - an app `<select name="app">` whose options carry `data-metrics` (a space-separated list);
      - a metric select;
      - `name="change" maxlength="120"`, `name="expect" maxlength="200"`;
      - a `type="date"` input `name="changed_on"` with the Sydney date as its value.
    - `measuring rows can be deleted, decided rows cannot`: a delete form appears only on rows with no verdict.
    - `experiment text is escaped`: a change of `<script>x</script>"` is rendered escaped, with no raw `<script>x`.

- [ ] **Step 2: Run** the test files. Expected: FAIL.

- [ ] **Step 3: Implement the section.**
  - The default date comes from `toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' })`.
  - A small inline script (no library) hides metric options that aren't in the selected app's `data-metrics`.
  - Rows show: app, change, "Expected: …", the metric label, before → after with the counts, and the status ("Measuring, verdict on …" or the verdict label).
  - Verdict labels: Worked, No clear change, Got worse, Not enough data before the change, Not enough data after the change.

- [ ] **Step 4: Run** the test files, then `npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -am "Experiments section on /insights (v5)"`, including the new files.

---

### Task 5: The public /experiments page

**Files:**
- Create: `src/render-experiments.ts` (`renderExperiments(list: ExperimentView[], now: number): string`)
- Modify: `src/server.ts` (`GET /experiments`, with `public, max-age=60`, through the existing `send`)
- Modify: `src/render.ts` (the footer links to "Experiments"; export `CSS` if needed, or reuse `TOKENS_CSS` plus a small page CSS)
- Modify: `README.md` (an "Experiments (v5)" section; the roadmap marks v5 as built)
- Test: `test/render-experiments.test.ts`, `test/render.test.ts`

- [ ] **Step 1: Write the failing tests:**
  - `lists experiments with real numbers and verdicts`:
    - A decided response-time row shows "Worked", "2.4 s → 0.6 s" and the day counts.
    - A measuring row shows "Measuring, verdict on".
  - `empty state`: "No experiments yet."
  - `intro states the rules`: it mentions 4 weeks and that failed experiments stay published.
  - `escapes experiment text`.
  - `no private data`: the output never contains `/insights` form markup or `name="form"`.
  - `render.test.ts`: `status footer links to experiments`, with `href="/experiments"`.

- [ ] **Step 2: Run** the test files. Expected: FAIL.

- [ ] **Step 3: Implement it.** Value formats:
  - response `1.2 s`;
  - uptime `99.50%` through `pct`;
  - PageSpeed as a whole number;
  - errors and visits `12 a week`, rounded.

  Dates are shown with `time()`-style UTC text and localised by the same inline script pattern.

- [ ] **Step 4: Run** `npm test`, `npx tsc --noEmit` and `npm run build`. Expected: PASS.

- [ ] **Step 5: Verify in the browser.** Use a copy of the Pi's database and the temporary `v4-preview`-style launch entry (removed afterwards).
  - Add an experiment on `/insights`. It shows on `/experiments`.
  - Delete it.
  - Check light, dark and 375 px, with no horizontal scroll.
  - The metric list changes when the app changes.

- [ ] **Step 6: Commit** `git add -A src test README.md && git commit -m "Public experiments page (v5)"`

---

### Task 6: Finish
- [ ] Memory: web server RSS and checker/insights peak, both under 100 MB.
- [ ] code-simplifier, then web-design-guidelines on both pages, then /code-review and /security-review. Then the final whole-branch reviewer. Fix what matters, tests first.
- [ ] Ask Mo before merging, pushing or deploying. No unit file changes this time, so the deploy is the usual one command.
