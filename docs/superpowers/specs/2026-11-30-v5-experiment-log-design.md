# v5: did it work (experiment log)

## Why
Mo is a product manager building a public portfolio. The experiment log shows hypothesis-driven work
measured with real data. Each entry records a change to an app, what he expects to happen and the
number that should move. Pulse compares before with after and gives an honest verdict, failures
included. The first experiments will be the app migrations off Lovable and Replit.

## Goals
- Record an experiment on `/insights`. The entry is public at once, as "measuring", before the result
  is known, which is what makes the log believable.
- About 4 weeks after the change, Pulse decides "Worked", "No clear change", "Got worse" or "Not enough
  data". It locks that verdict together with the before and after numbers.
- A public page at `status.vexto.app/experiments` lists every experiment with real numbers.

## Non-goals
- Detecting changes automatically from GitHub commits or deploys. Writing the hypothesis is the point.
- Statistics beyond the noise thresholds below. No p-values, no confidence intervals.
- Any other `/insights` data on the public page.
- Experiments in the weekly email or the focus rules.
- Editing an experiment. While it's measuring it can be deleted and added again.

## Anti-goals
- A verdict that changes after it's published. A locked verdict and its wording never change, even if
  the data is corrected or the thresholds are changed later.
- Hiding failures. There's no "private" or "hide" option.
- A confident verdict from too little data.

## Constraints
The project rules in `CLAUDE.md` apply:
- no runtime dependencies, no `fetch()`, erasable TypeScript, `node:sqlite`, `node:test`;
- epoch ms timestamps and UTC days;
- under 100 MB per process.

## Approaches
- **A. Work out every verdict fresh on each page view.** It's simple, but a published verdict could
  quietly change later.
- **B. Lock each verdict once, in the daily insights job (picked).** Pages show live numbers while an
  experiment is measuring. The nightly job decides once and stores the verdict and numbers. This is
  the same pattern as the weekly digest, which is frozen once sent.

## Design

### Metrics
"Better" is fixed for each metric, so there's no direction to choose.

| Metric key | Shown as | Source | Value for a window | Better | Real change needs |
|---|---|---|---|---|---|
| `response` | Response time | `daily_rollups` | `sum(avg_ms × checks) / sum(checks)`, in seconds | lower | 20% |
| `uptime` | Uptime | `daily_rollups` | `sum(ok_checks) / sum(checks)`, as % | higher | 0.5 percentage points |
| `performance` | PageSpeed performance | `pagespeed`, successful runs | mean score | higher | 10 points |
| `accessibility` | PageSpeed accessibility | `pagespeed`, successful runs | mean score | higher | 10 points |
| `best_practices` | PageSpeed best practices | `pagespeed`, successful runs | mean score | higher | 10 points |
| `seo` | PageSpeed SEO | `pagespeed`, successful runs | mean score | higher | 10 points |
| `errors` | Errors | `sentry_daily` | errors per week (total ÷ days × 7) | lower | 30%, and at least 5 more or fewer errors over 4 weeks |
| `visits` | Visits | `visits_daily` | visits per week (total ÷ days × 7) | higher | 20%, and at least 10 more or fewer visits over 4 weeks |

- The "over 4 weeks" floors compare the weekly rates × 4.
- The four PageSpeed scores are separate metrics, because fixes usually target one of them, such as
  accessibility (my call).

### Windows
- **Before:** up to 28 UTC days ending the day before the change day.
- **After:** 28 UTC days starting the day after the change day.
- The change day itself is left out of both, because deploy-day noise shouldn't count.
- **Which days count:**
  - Rollups and Sentry: a day counts as data when the source has a row for that app and day.
  - Visits: every day from the app's first visits row onward counts, with no row meaning 0 visits.
    Days before the first row don't count.
- **Minimums for each side:** at least 14 days of data, or at least 2 successful PageSpeed runs.
- **Metrics offered for an app:**
  - response time, uptime and the four PageSpeed scores, always;
  - errors, only when the app has any `sentry_daily` row;
  - visits, unless the app has `requests: true` (like Luna), since a newly migrated app has no visit
    data before its change.

  The server checks the same per-app list as the form, so anything else gets 400.
- **A before value of 0** (errors or visits) means the percentage test is treated as met, so only the
  absolute floor decides.
- **Response time** skips days where `avg_ms` is null (every check failed). Uptime still counts those days.

### Verdict
- **When:** the insights job decides an experiment on the first run on or after the change day + 29 days.
  That's once the 28th day after the change is complete, since data is stored up to yesterday.
- **A bad night doesn't lock a verdict.** The decision waits, up to 7 more days, while either of
  these holds:
  - for `visits`, the latest Cloudflare run in `job_runs` failed, or was not today;
  - the after side is under its minimum.

  After those 7 days it locks whatever it finds.
- **Not enough data before:** the before side is under its minimum.
- **Not enough data after:** the before side is fine but the after side is under its minimum.
- **Otherwise:**
  - **Worked:** the change in the "better" direction meets the threshold.
  - **Got worse:** the change in the other direction meets it.
  - **No clear change:** anything else.
- **Stored:**
  - the verdict;
  - the before and after values;
  - the before and after day (or run) counts;
  - `decided_at`.
- **Locked:** once decided, nothing on the row changes. The form can't delete it either.

### Data
A new STRICT table `experiments`:
- `id INTEGER PRIMARY KEY`, `app TEXT NOT NULL`;
- `change TEXT NOT NULL` (what changed, ≤ 120 characters);
- `expect TEXT NOT NULL` (what he expects, ≤ 200 characters);
- `metric TEXT NOT NULL` (a key from the table above);
- `changed_on TEXT NOT NULL` (a UTC day, `YYYY-MM-DD`);
- `created_at INTEGER NOT NULL`;
- `verdict TEXT`, `before_value REAL`, `after_value REAL`, `before_n INTEGER`, `after_n INTEGER`,
  `decided_at INTEGER` (all null while measuring).

Created with `CREATE TABLE IF NOT EXISTS`, so no migration is needed.

### Recording (on `/insights`)
- **A new "Experiments" section, below "Outages":**
  - a form to add one: app, metric (only those offered for that app, see Metrics), what changed, what
    you expect, and the change day (a date input, default today, at most 7 days in the past and never
    in the future, so most of the after-period is still unknown when the entry goes public; Mo's
    decision);
  - a list of all experiments, newest first, each with its status;
  - a Delete button on experiments still measuring.
- **Posts go to `POST /insights`,** with the same raw-path and `Origin` checks and the same 2 KB body
  limit as the outage notes. A hidden `form` field says which action it is: `note`,
  `experiment-add` or `experiment-delete`.
  - Text is cleaned like notes (control characters removed, whitespace collapsed).
  - Over-length text, an unknown app or metric, a bad or future date, or a delete on a decided
    experiment gets 400 or 404.
  - Success gets `303` to `/insights#experiment-<id>`, or to `#experiments` after a delete.

### Public page (`/experiments`)
- **Same look as the status page** (Geist, the same tokens, light and dark), linked from the status
  page footer ("Experiments").
- **One entry per experiment, newest change first:**
  - the app and the change;
  - "Expected: …";
  - the metric with its before and after values and the day counts;
  - the verdict, with its own colour;
  - "Recorded <date> · verdict <date>". A measuring entry says "Measuring, verdict on <date>" and
    shows the before value plus the after value so far, when there's any after data.
- **A short intro** explains the rules in one paragraph: 4 weeks each side, the thresholds, and that
  failures stay published.
- **Empty state:** "No experiments yet."
- **Caching:** `public, max-age=60`, like `/`. All text is escaped.

### Insights job
After the existing sections, a new "Experiments" step:
- decides every due experiment and logs `Experiments: decided N`;
- has its own try/catch, so a failure here never stops the job.

## Calls made without Mo (check these)
- The four PageSpeed scores are separate metrics, each needing a 10-point change.
- No editing. Delete and re-add while measuring.
- The change day itself is left out of both windows.
- Errors and visits are compared as weekly rates, because the before side can be shorter than 4 weeks.
- Measuring entries are public from the moment they're recorded.
- The decision waits up to 7 days for a bad Cloudflare night or a short after side.
- Visits are not offered for apps with `requests: true`. With a before value of 0, only the absolute
  floor decides.

## Left to the builder
- Module and function names. A pure `decide(...)` function with the thresholds as constants keeps
  them testable and easy to find.
- Layout details of both pages, matching the existing styles.
