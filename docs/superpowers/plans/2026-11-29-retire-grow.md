# Retire, grow or keep updating: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the placeholder card on `/insights` with real calls (Grow, Keep updating, Retire) for each app. The calls are built from Cloudflare Web Analytics visits and the date of the last GitHub commit.

**Architecture:**
- Two small readers, `src/cloudflare.ts` and `src/github.ts`. Each has a pure parser and a thin fetch, the same pattern as `sentry.ts`.
- The readers run inside the existing daily insights job and store their results in three new SQLite tables.
- A pure module, `src/usage.ts`, turns the stored rows into calls. `getInsights` attaches the result, and `render-insights.ts` draws the card.

**Tech Stack:** Node 26, `node:sqlite`, `node:https` via `src/http.ts`, `node:test`, erasable TypeScript, no runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-29-retire-grow-design.md`

## Global Constraints
- No runtime dependencies. Never use `fetch()`; use `getJson` and `postJson` from `src/http.ts`.
- Erasable TypeScript only: no enums, namespaces or parameter properties.
- Timestamps are epoch ms. Days are UTC `YYYY-MM-DD` strings.
- The app `name` is the storage key in every table.
- Insights run under 100 MB RSS (`MemoryMax=100M`).
- Tokens travel only in headers. No token in a URL, a log line or an error message.
- Thresholds are constants in `src/usage.ts`:
  - `WINDOW_DAYS = 28`
  - `RETIRE_BELOW = 50`
  - `GROW_AT = 200`
  - `STALE_COMMIT_DAYS = 90`
  - `STOPPED_DAYS = 14`
  - `STALE_RUN_DAYS = 3`
- The GitHub owner is fixed: `vextoapp`.
- Copy speaks to Mo as "you", in plain words, sentence case, with curly quotes and apostrophes in page text.
- The page must have no horizontal scroll at 375 px, in either light or dark mode.

## Review Focus
1. **A host in `apps.json` with a different case or a trailing dot.** Visits should still match the app: lower-case both sides (Task 2 test `parseVisits lower-cases hosts`).
2. **A Cloudflare response that is HTTP 200 but carries `errors`.** It must count as a failed run, not as zero visits (Task 2 test `parseVisits throws on GraphQL errors`).
3. **The window boundary.** The 28 days end yesterday (UTC). Today's partial day is never in the sum, and the day 28 days back is included (Task 4 test `visits28 sums the 28 full days ending yesterday`).
4. **A repo name with special characters, or a 404 because the repo was renamed.** A 404 is stored as an error and keeps the earlier `committed_at` (Task 3 test `fetchLastCommit keeps the error, not the throw`, and Task 4 test `storeCommit keeps the previous date on error`).
5. **An app removed from `apps.json` but still in the tables.** It never appears on the card (Task 4 test `getUsage ignores apps not in apps.json`).

---

### Task 1: The `repo` field and the new tables

**Files:**
- Modify: `src/config.ts`
- Modify: `src/db.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:
  - `App = { name; url; category; description; repo?: string }`
  - The tables `visits_daily (app TEXT NOT NULL, day TEXT NOT NULL, visits INTEGER NOT NULL, PRIMARY KEY (app, day)) STRICT`
  - `last_commit (app TEXT PRIMARY KEY, committed_at INTEGER, checked_at INTEGER NOT NULL, error TEXT) STRICT`
  - `job_runs (source TEXT PRIMARY KEY, ok_at INTEGER, error TEXT) STRICT`

- [ ] **Step 1: Write the failing tests**
```ts
test('loadApps keeps an optional repo', () => {
  const app = { name: 'A', url: 'https://a.vexto.app', category: 'Family', description: 'Does A', repo: 'a-app' };
  assert.deepEqual(loadApps(write([app])), [app]);
});
test('loadApps rejects a repo that is not a non-empty string', () => {
  const base = { name: 'A', url: 'https://a.vexto.app', category: 'Family', description: 'Does A' };
  assert.throws(() => loadApps(write([{ ...base, repo: 5 }])), /repo/);
  assert.throws(() => loadApps(write([{ ...base, repo: '' }])), /repo/);
});
```
- [ ] **Step 2: Run the tests and watch them fail**
  - Run: `node --disable-warning=ExperimentalWarning --test test/config.test.ts`
  - Expected: the second test FAILS, because `repo` isn't validated yet.
- [ ] **Step 3: Implement the validation and the tables**
  - In `loadApps`, if `repo !== undefined && (typeof repo !== 'string' || repo === '')`, throw `${path}: repo must be a non-empty string: ...`.
  - Add the three `CREATE TABLE IF NOT EXISTS` statements to `openDb`, each with a one-line comment in the existing style.
- [ ] **Step 4: Run all the tests and the type check**
  - Run: `npm test && npx tsc --noEmit`
  - Expected: all tests PASS and there are no type errors.
- [ ] **Step 5: Commit** with the message `Apps can name their GitHub repo; tables for visits, commits and job runs`

### Task 2: The Cloudflare reader

**Files:**
- Create: `src/cloudflare.ts`
- Create: `test/fixtures/cloudflare-rum.json`
- Test: `test/cloudflare.test.ts`

**Interfaces:**
- Consumes: `postJson` from `src/http.ts`.
- Produces:
  - `type DayVisits = { day: string; visits: number }`
  - `parseVisits(json: unknown): Map<string, DayVisits[]>`: keys are lower-cased hosts with any trailing `.` removed. It throws `Error('Cloudflare: <first error message>')` when `json.errors` is a non-empty array.
  - `fetchVisits(token: string, account: string, from: string, to: string): Promise<Map<string, DayVisits[]>>`

- [ ] **Step 1: Write the fixture**
  - The shape is `{"data":{"viewer":{"accounts":[{"rumPageloadEventsAdaptiveGroups":[{"sum":{"visits":12},"dimensions":{"date":"2026-11-27","requestHost":"kata.vexto.app"}}, …]}]}},"errors":null}`.
  - Include two days for `kata.vexto.app`, one row for `Basil.Vexto.App` (upper case, to test case-folding), and one row for a host that isn't in `apps.json`.
- [ ] **Step 2: Write the failing tests**
  - `parseVisits groups rows by host and day`: `kata.vexto.app` returns its two `{day, visits}` entries, sorted by day.
  - `parseVisits lower-cases hosts`: `map.get('basil.vexto.app')` is defined.
  - `parseVisits throws on GraphQL errors`: `assert.throws(() => parseVisits({ data: null, errors: [{ message: 'not authorized' }] }), /Cloudflare: not authorized/)`.
  - `parseVisits of an account with no sites is empty`: `{ data: { viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: [] }] } }, errors: null }` gives `size === 0`.
- [ ] **Step 3: Run them and watch them fail**
  - Run: `node --disable-warning=ExperimentalWarning --test test/cloudflare.test.ts`
  - Expected: FAIL, because the module doesn't exist yet.
- [ ] **Step 4: Implement `parseVisits` and `fetchVisits` in `src/cloudflare.ts`**
  - `fetchVisits` posts `{ query, variables: { account, from, to } }` to `https://api.cloudflare.com/client/v4/graphql` with `authorization: Bearer ${token}`.
  - Use the query from the spec verbatim.
  - If one host appears twice for the same day, sum the visits.
- [ ] **Step 5: Run the tests**
  - Run: same as Step 3, then `npm test`.
  - Expected: all tests PASS.
- [ ] **Step 6: Commit** with the message `Cloudflare reader: visits per host per day`

### Task 3: The GitHub reader

**Files:**
- Create: `src/github.ts`
- Test: `test/github.test.ts`

**Interfaces:**
- Consumes: `getJson` from `src/http.ts`.
- Produces:
  - `parseLastCommit(json: unknown): number | null`: epoch ms of `[0].commit.committer.date`. Returns null for `[]`.
  - `type CommitResult = { committed_at: number | null; error: string | null }`
  - `fetchLastCommit(token: string, repo: string, get = getJson): Promise<CommitResult>`. It never throws. `HTTP 409` (an empty repository) gives `{ committed_at: null, error: null }`. Any other failure gives `{ committed_at: null, error: err.message }`.

- [ ] **Step 1: Write the failing tests**
  - `parseLastCommit reads the committer date`: `[{ commit: { committer: { date: '2026-08-01T10:00:00Z' } } }]` gives `Date.parse('2026-08-01T10:00:00Z')`.
  - `parseLastCommit of an empty list is null`.
  - `fetchLastCommit builds the URL and headers`: use a fake `get` that records its arguments. The URL is `https://api.github.com/repos/vextoapp/a%20b/commits?per_page=1` for repo `a b`. The headers include `authorization: 'Bearer T'`, `accept: 'application/vnd.github+json'` and `x-github-api-version: '2022-11-28'`.
  - `fetchLastCommit treats 409 as an empty repo`: the fake `get` rejects with `new Error('HTTP 409')`, and the result is `{ committed_at: null, error: null }`.
  - `fetchLastCommit keeps the error, not the throw`: a rejection with `HTTP 404` gives `{ committed_at: null, error: 'HTTP 404' }`.
- [ ] **Step 2: Run them and watch them fail**
  - Run: `node --disable-warning=ExperimentalWarning --test test/github.test.ts`
  - Expected: FAIL, because the module doesn't exist yet.
- [ ] **Step 3: Implement `src/github.ts`**
  - Before writing the header, confirm the current `X-GitHub-Api-Version` value with Context7 or GitHub's REST docs. If it differs, ledger a ruling and update the test.
- [ ] **Step 4: Run the tests**
  - Run: same as Step 2, then `npm test`.
  - Expected: all tests PASS.
- [ ] **Step 5: Commit** with the message `GitHub reader: last commit per repo`

### Task 4: Storing the data and making the calls

**Files:**
- Create: `src/usage.ts`
- Modify: `src/insights-model.ts`: `Insights` gains `usage: Usage`, and `getInsights` sets it with `getUsage(db, apps, now)`.
- Test: `test/usage.test.ts`
- Test: `test/insights-model.test.ts` (one assertion that `usage` is present)

**Interfaces:**
- Consumes: `DayVisits` (Task 2), `CommitResult` (Task 3), `App` (Task 1).
- Produces:
  ```ts
  export type Call = 'grow' | 'keep' | 'retire';
  export type AppUsage = {
    app: string;
    state: 'none' | 'collecting' | 'stopped' | 'ready';
    visits28: number;
    committed_at: number | null;
    call: Call | null;
  };
  export type Usage = {
    total: number;          // apps in apps.json
    reporting: number;      // state !== 'none'
    ready: number;          // state === 'ready'
    paused: { ok_at: number | null; error: string | null } | null; // non-null: calls held
    apps: AppUsage[];       // in apps.json order
  };
  utcDay(ms: number): string // 'YYYY-MM-DD'
  storeVisits(db: DatabaseSync, apps: App[], visits: Map<string, DayVisits[]>, ts: number): number // apps matched
  storeCommit(db: DatabaseSync, app: string, r: CommitResult, ts: number): void
  recordRun(db: DatabaseSync, source: string, ts: number, error: string | null): void
  usageCall(visits28: number, committedAt: number | null, now: number): Call | null
  getUsage(db: DatabaseSync, apps: App[], now: number): Usage
  ```

**Rules** (from the spec, using the constants in Global Constraints):
- `today` is `utcDay(now)`.
- The window is from `utcDay(now - 28·DAY)` to `utcDay(now - 1·DAY)`, both included.
- An app's state:
  - `none`: no rows at all.
  - `stopped`: it has rows, but none with `day >= utcDay(now - 14·DAY)`.
  - `collecting`: it has recent rows, but its first day is after `utcDay(now - 28·DAY)`.
  - `ready`: anything else.
- `usageCall`:
  - `visits28 >= 200` gives `'grow'`.
  - Otherwise, a null `committedAt` gives `null`.
  - Otherwise, a commit age of 90 days or less (`now - committedAt <= 90·DAY`) gives `null`.
  - Otherwise, `visits28 >= 50` gives `'keep'`, and anything lower gives `'retire'`.
- `call` is set only when the state is `ready` and `paused === null`.
- `paused` is non-null when the `job_runs` row for `cloudflare` is missing, or when its `ok_at` is null or older than `now - 3·DAY`.
- `storeVisits` matches each app by `new URL(app.url).host.toLowerCase()` and upserts the rows. `recordRun(ok)` sets `ok_at = ts, error = null`. `recordRun(error)` keeps `ok_at` and sets `error`.
- `storeCommit` with an error keeps the previous `committed_at` and sets `checked_at` and `error`.

- [ ] **Step 1: Write the failing tests** (`openDb(':memory:')`, `NOW = Date.parse('2026-11-29T12:00:00Z')`, with a helper `seed(app, offsets: number[], visits)` that inserts rows at `day(offset)` and a fresh `recordRun(db, 'cloudflare', NOW, null)`)
  - `usageCall boundaries`:
    - `usageCall(200, null, NOW) === 'grow'`
    - `usageCall(199, NOW - 91*DAY, NOW) === 'keep'`
    - `usageCall(50, NOW - 91*DAY, NOW) === 'keep'`
    - `usageCall(49, NOW - 91*DAY, NOW) === 'retire'`
    - `usageCall(10, NOW - 90*DAY, NOW) === null`
    - `usageCall(10, null, NOW) === null`
  - `visits28 sums the 28 full days ending yesterday`: seed offsets `0` (today, 100 visits), `1`, `28` and `29` with 1 visit each. The result is `visits28 === 2`.
  - `an app first seen 27 days ago is collecting, 28 days ago is ready`.
  - `an app with no rows in 14 days is stopped and gets no call`: seed offset 15 with 300 visits; the result is `state === 'stopped'` and `call === null`.
  - `stale or missing Cloudflare run pauses every call`:
    - With no `job_runs` row, `paused` is non-null and every `call` is null.
    - With `recordRun(db,'cloudflare', NOW - 4*DAY, null)`, `paused` is non-null too.
  - `storeVisits matches hosts case-insensitively and counts matched apps`: an app with url `https://Kata.Vexto.App` matches the key `kata.vexto.app`, and the function returns 1.
  - `storeCommit keeps the previous date on error`.
  - `getUsage ignores apps not in apps.json`: seed rows for `Gone`; `Gone` is not in `apps` and is not counted in `reporting`.
- [ ] **Step 2: Run them and watch them fail**
  - Run: `node --disable-warning=ExperimentalWarning --test test/usage.test.ts`
  - Expected: FAIL, because the module doesn't exist yet.
- [ ] **Step 3: Implement `src/usage.ts` and wire `getUsage` into `getInsights`**
  - Use one prepared query per app: `SELECT min(day) AS first, max(day) AS last, sum(CASE WHEN day BETWEEN :from AND :to THEN visits ELSE 0 END) AS v FROM visits_daily WHERE app = :app`.
  - Update `test/render-insights.test.ts`'s `page` helper to pass an empty `usage` object, so the type check passes.
- [ ] **Step 4: Run the tests and the type check**
  - Run: `npm test && npx tsc --noEmit`
  - Expected: all tests PASS and there are no type errors.
- [ ] **Step 5: Commit** with the message `Usage calls: grow, keep updating or retire from visits and last commit`

### Task 5: The daily job

**Files:**
- Modify: `src/insights.ts`, adding two sections after Sentry and before PageSpeed. Each gets its own try/catch.
- Modify: `deploy/vexto-pulse-insights.service`, updating only the header comment so it lists the new env settings.

**Interfaces:**
- Consumes: `fetchVisits` (Task 2), `fetchLastCommit` (Task 3), and `storeVisits`, `storeCommit` and `recordRun` (Task 4).

**Behaviour:**
- **Cloudflare:**
  - It needs `CF_API_TOKEN` and `CF_ACCOUNT_ID`. If either is missing, log `Cloudflare: skipped (no CF_API_TOKEN or CF_ACCOUNT_ID)`.
  - The window is `from = utcDay(ts - 28·DAY)`, `to = utcDay(ts - 1·DAY)`.
  - Store the rows inside a transaction, then `recordRun('cloudflare', ts, null)` and log `Cloudflare: N of 26 apps reporting visits`.
  - On failure, roll back, call `recordRun('cloudflare', ts, message)` and log `Cloudflare: failed: <message>`.
- **GitHub:**
  - It needs `GITHUB_TOKEN`. If it's missing, log `GitHub: skipped (no GITHUB_TOKEN)`.
  - For each app with a `repo`, run one request at a time: call `storeCommit`, and on an error log `<app>: GitHub failed: <error>`.
  - At the end, log `GitHub: K of M repos read`.

- [ ] **Step 1: Implement**
  - Export `utcDay` from `src/usage.ts` (Task 4) and import it here rather than defining it again.
- [ ] **Step 2: Build and run it locally with no new env**
  - Run: `npm run build && PULSE_DB=/tmp/pulse-test.db node dist/insights.js` (keep `SENTRY_TOKEN` and `PAGESPEED_KEY` unset).
  - Expected: four `skipped` lines and exit code 0.
- [ ] **Step 3: Run the tests and the type check**
  - Run: `npm test && npx tsc --noEmit`
  - Expected: all tests PASS.
- [ ] **Step 4: Commit** with the message `Insights job reads Cloudflare visits and GitHub commits`

### Task 6: The card

**Files:**
- Modify: `src/render-insights.ts`, replacing the `soon-h` section, adding a third `<details>` block to `REFERENCE`, and adding CSS for the call list.
- Test: `test/render-insights.test.ts`, replacing the test `retire and grow is a placeholder that counts apps`.

**Interfaces:**
- Consumes: `Usage` and `AppUsage` (Task 4), through `i.usage`.

**Card states:**
- **Paused.** The heading is "Visit numbers are out of date". The text is "Pulse last read Cloudflare ${time(ok_at)} (or 'never'). Calls are paused so a gap doesn't look like nobody visiting.", followed by the escaped error if one exists.
- **Nothing ready.** This is today's look, with the meter filled to `reporting/total` and the line "N of 26 apps reporting visits. Calls start once an app has 4 weeks of visits."
- **Calls.**
  - The groups are **Grow** ("People use these. Worth more of your time."), **Keep updating** ("Used, but untouched for 3 months. Refresh before they rot.") and **Retire** ("Barely visited and untouched for 3 months.").
  - A group with no apps is left out.
  - Sort Grow by visits, highest first. Sort the other groups by visits, lowest first.
  - Each line reads `<b>App</b> 412 visits in 4 weeks, last commit 12 days ago`. If there's no date, it says "no repo linked".
  - Commit age is in days under 60, otherwise whole months (`Math.floor(days / 30)`).
  - A footer line reads "X more apps have no call. Y aren't reporting visits yet." Include "Z stopped reporting: check their snippet (names)" when Z > 0.
- **Reference:** a new `<details>` titled "How Pulse makes these calls", listing the three rules plus the 4-week, 2-week and 3-day conditions in one short list.

- [ ] **Step 1: Write the failing tests** (`usage(over)` builds a `Usage` with `paused: null`)
  - `the usage card shows calls in group order with numbers`: Kata is grow with 412 visits and a commit 12 days ago, Basil is keep with 96 visits and a commit 120 days ago, and Mulch is retire with 12 visits and no date. Assert:
    - `html.indexOf('Grow') < html.indexOf('Keep updating') < html.indexOf('Retire')`;
    - a match for `/Kata<\/b> 412 visits in 4 weeks, last commit 12 days ago/`;
    - a match for `/last commit 4 months ago/`;
    - a match for `/no repo linked/`.
  - `the usage card without ready apps keeps the honest placeholder`: `/3 of 26 apps reporting visits/`.
  - `paused usage says the numbers are out of date and shows no calls`: no match for `/Retire<\/h3>/`, and a match for `/out of date/`.
  - `stopped apps are named in the footer`.
  - `app names in the usage card are escaped`.
- [ ] **Step 2: Run them and watch them fail**
  - Run: `node --disable-warning=ExperimentalWarning --test test/render-insights.test.ts`
  - Expected: the new tests FAIL.
- [ ] **Step 3: Implement the card, the reference block and the CSS**
  - Reuse the page's tokens, `.card`, `esc` and `time`.
- [ ] **Step 4: Run all the tests and the type check**
  - Run: `npm test && npx tsc --noEmit`
  - Expected: all tests PASS.
- [ ] **Step 5: Preview locally**
  - Copy the Pi's database, or seed `/tmp/pulse-test.db` with a few `visits_daily`, `last_commit` and `job_runs` rows.
  - Run the server through a temporary launch config, then revert it.
  - Check at 375 px and on desktop, in light and dark, with no horizontal scroll.
  - Take screenshots.
- [ ] **Step 6: Commit** with the message `Insights: retire, grow or keep updating card`

### Task 7: README, live checks and deploy (needs Mo)

**Files:**
- Modify: `README.md`, in the Insights section. Cover:
  - the card and its rules;
  - the `repo` field;
  - the env settings `CF_API_TOKEN`, `CF_ACCOUNT_ID` and `GITHUB_TOKEN`, and how to create each token (Cloudflare: Account → Account Analytics → Read; GitHub: a fine-grained token, owner `vextoapp`, all repositories, Contents: read, Metadata: read).

- [ ] **Step 1: Write the README and commit it** with the message `README: retire, grow or keep updating`.
- [ ] **Step 2: Stop and ask Mo** for the tokens and account ID. Use the clipboard flow from v3: validate the shape without printing, use `pbpaste` into a private file on the Pi, clear the clipboard, then have Mo run the sudo script that appends to `/etc/vexto-pulse/env` and prints names only.
- [ ] **Step 3: Confirm the Cloudflare schema live**
  - From the Mac, with the token in an env var read from the clipboard (never echoed), post the spec's query for the last 7 days and an introspection query on `rumPageloadEventsAdaptiveGroups`.
  - Expected: HTTP 200 with no `errors`. If a field name differs, fix `src/cloudflare.ts` and the fixture, ledger a ruling, and re-run the tests.
- [ ] **Step 4: Confirm GitHub live** with one request for `vextoapp/vexto-pulse`. Expected: a date from the last few days.
- [ ] **Step 5: Run the final checks**
  - Run code-simplifier, web-design-guidelines on `render-insights.ts`, `/code-review` and `/security-review`.
  - Fix what matters, and report each result.
- [ ] **Step 6: Measure memory**
  - Run: `/usr/bin/time -l node dist/insights.js` with the new env and `PULSE_DB` set to a copy of the database.
  - Expected: maximum resident set size under 100 MB.
- [ ] **Step 7: Ask Mo before merging, pushing and deploying.** The deploy is the usual one-line command plus the Pi password. Afterwards, run `sudo systemctl start vexto-pulse-insights` (Mo types the password) and read the log lines with `journalctl -u vexto-pulse-insights -n 40`.
- [ ] **Step 8: Follow-ups, not part of this branch**
  - Fill in `repo` values from the migration chat's report lines.
  - Stage 2 sign-off: once the first migrated app reports visits, compare Pulse's stored visits with the Cloudflare dashboard.
