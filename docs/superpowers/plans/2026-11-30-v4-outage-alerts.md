# v4 Outage Alerts and Notes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Email Mo when an outage opens and when it closes. Let him add a one-line note per outage on
`/insights`, which then shows on the public status page.

**Architecture:**
- The checker sends any outstanding alert emails after its transaction commits, using alert columns
  on `incidents`. A failed send is retried on the next run.
- The web server gains its first write path, `POST /insights`, which saves a note. It sits behind
  Cloudflare Access and checks `Origin`.
- Notes flow into `/api/status`, the public "Recent problems" list and a new "Outages" section on `/insights`.

**Tech Stack:** Node 26, TypeScript (erasable only), `node:sqlite`, `node:http`/`node:https` via
`src/http.ts`, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-30-v4-outage-alerts-design.md`

## Global Constraints
- No runtime dependencies. No `fetch()`: use `postJson` from `src/http.ts`.
- Erasable-only TypeScript: no enums, namespaces or parameter properties.
- Timestamps are epoch ms.
- An app's `name` is its storage key. Alerts and notes only for apps in `apps.json`.
- Notes are at most 200 characters, plain text, and always escaped with `esc()` from `src/render.ts`.
- Resend settings come from the env file: `RESEND_API_KEY`, `DIGEST_TO`, `DIGEST_FROM`, plus `RESEND_BASE` for tests.
  - Default sender: `Vexto Pulse <pulse@vexto.app>`.
  - One attempt per run, with a 15 000 ms timeout.
- Insights URL: `https://status.vexto.app/insights`. Allowed POST origin: `process.env.PULSE_ORIGIN ?? 'https://status.vexto.app'`.
- Email times are in `Australia/Sydney`. Durations use `longDuration()` from `src/render.ts`.

## Review Focus
1. **Resend fails for several runs in a row:** no double emails, and the next successful run sends one email for everything outstanding. Task 2 pins this with `a failed send leaves alerts outstanding and the next run sends them once`.
2. **An existing database with past incidents is upgraded:** none of them is ever emailed. Task 1 pins this with `migration marks existing incidents as alerted`.
3. **The web server and checker start at the same moment on an old database:** the migration runs once, cleanly. Task 1 pins this with `opening the same file twice migrates once`.
4. **A note containing `<script>` or quotes:** shown as text on the public page and inside the input's `value`. Task 4 and Task 5 each have an escaping test.
5. **A POST with a foreign or missing `Origin`:** rejected with 403, and nothing is saved. Task 5 pins this with `foreign or missing origin is rejected`.

---

### Task 1: Alert and note columns, with a one-time migration

**Files:**
- Modify: `src/db.ts` (after the `CREATE TABLE` block, before `return db`)
- Create: `test/db.test.ts`

**Interfaces:**
- Produces: `incidents` gains `open_alert_at INTEGER`, `close_alert_at INTEGER` and `note TEXT`, all nullable.

- [ ] **Step 1: Write the failing tests** in `test/db.test.ts`. Use a temp file under `os.tmpdir()`, created with the old schema first: run the current `incidents` `CREATE TABLE` by hand plus a `checks` table, then call `openDb(path)`.
  - `migration adds the columns`: `PRAGMA table_info(incidents)` includes `open_alert_at`, `close_alert_at` and `note`.
  - `migration marks existing incidents as alerted`: one closed incident and one open incident ('Kata') exist before migrating. After it, both have non-null `open_alert_at` and `close_alert_at`, and 'Kata' is still open (`ended_at IS NULL`).
  - `migration closes the orphaned Oswathi incident`:
    - Before migrating, there's an open 'Oswathi' incident (`started_at` 1000) and Oswathi checks at ts 1000 and 5000.
    - After it, `ended_at = 5000` and `duration_s = 4`.
    - With no Oswathi checks at all, `ended_at = started_at` and `duration_s = 0`.
  - `opening the same file twice migrates once`: migrate, insert a new incident with null alert columns, call `openDb(path)` again. The new row's alert columns are still null.
  - `a fresh in-memory database has the columns`: `openDb(':memory:')` has them, and an inserted incident has null alert columns.

- [ ] **Step 2: Run** `node --disable-warning=ExperimentalWarning --test test/db.test.ts`. Expected: FAIL (the columns are missing).

- [ ] **Step 3: Implement the migration in `openDb`.**
  - Run `BEGIN IMMEDIATE`, so a second process waits on `busy_timeout`, then read `PRAGMA table_info(incidents)`.
  - Only if `note` is missing, in the same transaction:
    - add the three columns;
    - `UPDATE incidents SET open_alert_at = :now, close_alert_at = :now`;
    - close open 'Oswathi' rows, with `ended_at = coalesce((SELECT max(ts) FROM checks WHERE app = 'Oswathi'), started_at)` and `duration_s = (ended_at - started_at) / 1000` rounded.
  - Then `COMMIT`, or `ROLLBACK` and rethrow on error.
  - Comment it as a one-time v4 migration. Oswathi is the pre-rename name of Uswati.

- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS, and the whole suite stays green.

- [ ] **Step 5: Commit** `git add src/db.ts test/db.test.ts && git commit -m "Incidents: alert and note columns, one-time migration (v4)"`

---

### Task 2: Alert emails

**Files:**
- Create: `src/alerts.ts`
- Modify: `src/render.ts` (export the existing `plainError`)
- Create: `test/alerts.test.ts`

**Interfaces:**
- Consumes: the Task 1 columns; `postJson` from `src/http.ts`; `esc`, `longDuration` and `plainError` from `src/render.ts`.
- Produces:
  - `type AlertKind = 'down' | 'up'`
  - `type AlertRow = { id: number; app: string; url: string; started_at: number; ended_at: number | null; duration_s: number | null; error: string | null }`
  - `pendingAlerts(db: DatabaseSync, apps: App[], now: number): { down: AlertRow[]; up: AlertRow[] }`
    - `down`: open incidents with null `open_alert_at`.
    - `up`: closed incidents with null `close_alert_at`.
    - Only apps in `apps.json`. Oldest first.
    - `error` is from the newest `ok = 0` check for that app with `ts` between `started_at` and `coalesce(ended_at, now)`.
  - `alertEmail(kind: AlertKind, rows: AlertRow[], insightsUrl: string): { subject: string; html: string; text: string }`
  - `markAlerted(db: DatabaseSync, kind: AlertKind, ids: number[], ts: number): void`
    - `down` sets `open_alert_at`.
    - `up` sets `close_alert_at`, and sets `open_alert_at = coalesce(open_alert_at, ts)`.
  - `sendAlerts(db: DatabaseSync, apps: App[], env: Record<string, string | undefined>, now: number, post = postJson): Promise<string[]>` returns log lines.

- [ ] **Step 1: Write the failing tests** in `test/alerts.test.ts`. Set `process.env.TZ = 'Australia/Sydney'` and use a local stub server like `test/digest-job.test.ts`. Tests:
  - `pendingAlerts picks open unalerted and closed unalerted incidents for listed apps only`: an incident for an app missing from `apps` is excluded, and already-alerted ones are excluded.
  - `the error comes from the last failed check inside the outage`: failed checks ('ETIMEDOUT' then 'HTTP 502'), then a success; the closed row's `error === 'HTTP 502'`.
  - Subjects:
    - `down subject names up to two apps`: 'Kata is down', 'Kata and Cashew are down', '3 apps are down'.
    - `up subject`: one row with duration_s 1500 gives 'Kata is back up after 25 minutes'; two rows give '2 apps are back up'.
  - `email body has start time, error, duration and links`:
    - The text contains the Sydney start time.
    - It contains `plainError(error)`.
    - For `up`, it contains `longDuration(duration_s)`.
    - It contains the app URL and `https://status.vexto.app/insights#outage-<id>`.
    - The HTML escapes an app name `A<b>`.
  - `a closed outage that never got a down email only gets the up email, and both columns are set`.
  - `sendAlerts sends one email per kind with a stable idempotency key`:
    - Two down rows give exactly one POST.
    - The body `to` is `[DIGEST_TO]`.
    - The header `idempotency-key` is `pulse-down-<sorted ids joined by '-'>`.
    - The rows are marked afterwards.
  - `a failed send leaves alerts outstanding and the next run sends them once`:
    - A stub returning 500 means the columns stay null and the returned line contains `not sent`.
    - Run again with a 200 stub: one POST, then the columns are set.
    - A third run makes no POST.
  - `no RESEND_API_KEY or DIGEST_TO sends nothing and says so`: returns one line containing `not emailed`, and the columns stay null.

- [ ] **Step 2: Run** `node --disable-warning=ExperimentalWarning --test test/alerts.test.ts`. Expected: FAIL (the module is missing).

- [ ] **Step 3: Implement `src/alerts.ts`** to these signatures.
  - Format times with `toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })`.
  - Build the HTML with the same inline-styled card as `digestEmail` in `src/render-digest.ts`.
  - In `sendAlerts`:
    - Down first, then up.
    - Skip a kind with no rows.
    - Make one `post(...)` per kind, with a 15 000 ms timeout.
    - Catch errors and return `Alerts: <kind> not sent: <message>`.
    - Mark rows only on success.

- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git add src/alerts.ts src/render.ts test/alerts.test.ts && git commit -m "Alert emails for outages opening and closing (v4)"`

---

### Task 3: The checker sends alerts

**Files:**
- Modify: `src/checker.ts` (the end of the file: the transaction and close)
- Modify: `deploy/vexto-pulse-checker.service` (add `EnvironmentFile=-/etc/vexto-pulse/env` after `WorkingDirectory`)
- Modify: `README.md` (insights env section and the deploy note)

**Interfaces:**
- Consumes: `sendAlerts` from Task 2.

- [ ] **Step 1: Restructure the end of `checker.ts`.**
  - On error: `ROLLBACK`, `db.close()`, rethrow.
  - On success, after `COMMIT`: `try { for (const line of await sendAlerts(db, apps, process.env, Date.now())) console.log(line); } catch (err) { console.error('Alerts failed:', err); }`, then `db.close()`.
  - An alert failure must never make the run exit non-zero.

- [ ] **Step 2: Verify.**
  - Run `npm run build && npx tsc --noEmit`. Expected: no errors.
  - Run `PULSE_DB=$SCRATCH/v4.db npm run check` against the real apps, with no Resend env. Expected: the usual lines for every app, then `Alerts: …` lines only if an outage is pending, and exit 0.

- [ ] **Step 3: Update the README.**
  - In the insights env section, say the checker also reads `/etc/vexto-pulse/env` (for alert emails).
  - In the deploy section, say this release changes a unit file, so repeat step 4.
  - Add an "Alerts (v4)" section: when emails go out, the one-email-per-kind rule, retries, and that nothing before v4 is emailed.

- [ ] **Step 4: Commit** `git add src/checker.ts deploy/vexto-pulse-checker.service README.md && git commit -m "Checker emails outage alerts after each run (v4)"`

---

### Task 4: Notes on the public page and API

**Files:**
- Modify: `src/status.ts` (`Incident` type and the incidents query, around lines 28 and 82–88)
- Modify: `src/render.ts` (`renderHistory`)
- Test: `test/status.test.ts`, `test/render.test.ts`

**Interfaces:**
- Produces: `Incident` gains `note: string | null`, and `/api/status` incidents carry it.

- [ ] **Step 1: Write the failing tests.**
  - `status.test.ts` `incidents include their note`: an incident with note 'Railway restart' gives `getStatus(...).incidents[0].note === 'Railway restart'`. A row without a note gives `null`.
  - `render.test.ts`:
    - `an incident note shows under its sentence, escaped`: a note `<script>x</script> "hi"` appears as `&lt;script&gt;x&lt;/script&gt; &quot;hi&quot;` inside the history list item, and the raw `<script>x` doesn't appear.
    - `an incident without a note has no note element`.

- [ ] **Step 2: Run** `node --disable-warning=ExperimentalWarning --test test/status.test.ts test/render.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement the public side.**
  - Select `note` in the incidents query.
  - In `renderHistory`, append `<p class="note">${esc(note)}</p>` after the sentence when it's set.
  - Add a quiet style for `.note` next to the existing `.history` CSS: muted colour, and a left rule or indent.

- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.

- [ ] **Step 5: Commit** `git add src/status.ts src/render.ts test/status.test.ts test/render.test.ts && git commit -m "Outage notes on the status page and /api/status (v4)"`

---

### Task 5: The note form on /insights

**Files:**
- Create: `src/notes.ts`
- Modify: `src/insights-model.ts` (`Insights` gains `outages`)
- Modify: `src/render-insights.ts` (new `outagesSection`, placed after the "Do this first" section)
- Modify: `src/server.ts` (allow `POST /insights`)
- Modify: `README.md` (`/insights` section)
- Test: `test/notes.test.ts`, `test/render-insights.test.ts`, `test/insights-model.test.ts`

**Interfaces:**
- Consumes: the `note` column from Task 1.
- Produces:
  - `type OutageRow = { id: number; app: string; started_at: number; ended_at: number | null; duration_s: number | null; note: string | null }`
  - `Insights.outages: OutageRow[]`: the last 30 days (`ended_at IS NULL OR ended_at >= now - 30 days`), for listed apps, newest first.
  - In `src/notes.ts`:
    - `cleanNote(raw: string): string`: removes control characters and line breaks, collapses whitespace and trims.
    - `saveNote(db: DatabaseSync, apps: App[], id: number, note: string): boolean`: an empty note stores `NULL`. Returns false for an unknown id or an app not listed.
    - `handleNotePost(req: IncomingMessage, db: DatabaseSync, apps: App[], origin: string): Promise<{ status: number; location?: string }>`

- [ ] **Step 1: Write the failing tests.**
  - `test/notes.test.ts`. Build `req` as a `Readable.from([body])` with `headers` attached.
    - `cleanNote strips control characters and line breaks`: `'  Railway\nrestart\u0007  '` gives `'Railway restart'`.
    - `saved note round-trips and empty clears it`.
    - `foreign or missing origin is rejected`: `origin: https://evil.example` → 403; no `origin` header → 403. The note is unchanged in both.
    - `wrong content type is 400`; `body over 2048 bytes is 413`; `note over 200 characters after cleaning is 400`; `non-numeric id is 400`; `unknown id is 404`.
    - `valid post saves and redirects`: `{ status: 303, location: '/insights#outage-<id>' }`.
  - `test/insights-model.test.ts` `outages lists the last 30 days for listed apps, newest first`.
  - `test/render-insights.test.ts`:
    - `outages section has a form per outage`:
      - The section has `id="outage-<id>"`, `method="post"`, `action="/insights"`, a hidden `id` input, and a `name="note"` input with `maxlength="200"`.
      - A note `a"b<c` is escaped in `value`.
      - It says "ongoing" for an open outage.
    - `no outages says so`: "No outages in the last 30 days."

- [ ] **Step 2: Run** `node --disable-warning=ExperimentalWarning --test test/notes.test.ts test/insights-model.test.ts test/render-insights.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement the form side.**
  - `handleNotePost` checks, in this order:
    1. `origin` header equals `origin` → else 403;
    2. content type starts with `application/x-www-form-urlencoded` → else 400;
    3. reads the body, stopping past 2048 bytes → 413;
    4. parses with `URLSearchParams`; `id` must match `/^\d+$/` → else 400;
    5. cleans the note; over 200 characters → 400;
    6. `saveNote` → 404 if false, otherwise 303.
  - In `server.ts`:
    - Allow `POST` only when `path === '/insights'` and the raw-path check passes. Any other POST stays 405.
    - Answer the POST with `cache-control: no-store` and the `location` header.
    - Pass `process.env.PULSE_ORIGIN ?? 'https://status.vexto.app'` as the origin.
  - On `/insights`, `outagesSection` follows the page's card and label styles. Each row shows the app, `time(started_at)` and the duration, or "ongoing".
  - Add a README line explaining notes and that they appear publicly.

- [ ] **Step 4: Run** the same command, then `npm test`, `npx tsc --noEmit` and `npm run build`. Expected: all pass.

- [ ] **Step 5: Verify in the browser.**
  - Start a local server on a copy of the Pi's database with `PULSE_ORIGIN=http://localhost:3000`.
  - Save a note on `/insights`, and check it shows on `/` and in `/api/status`.
  - Check light, dark and a 375 px width.
  - Run `curl -X POST` with a foreign `Origin`. Expected: 403.

- [ ] **Step 6: Commit** `git add src/notes.ts src/insights-model.ts src/render-insights.ts src/server.ts README.md test/notes.test.ts test/insights-model.test.ts test/render-insights.test.ts && git commit -m "Outage notes from /insights (v4)"`

---

### Task 6: Finish
- [ ] Measure the memory: web server RSS with `ps` and the checker with `/usr/bin/time -l node dist/checker.js`. Both must be under 100 MB.
- [ ] Run code-simplifier on the changed code, web-design-guidelines on the `/insights` and status page changes, then /code-review and /security-review. Fix what matters, with tests first.
- [ ] Ask Mo before merging, pushing or deploying.
  - The deploy needs the unit copy and `daemon-reload` (README step 4).
  - After the deploy, check the checker logs and, ideally, send one real test email.
