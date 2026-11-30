# Retire, grow or keep updating (design)

## Why
Mo owns 26 apps and has limited time. The placeholder card on `/insights` promised a monthly answer to "which apps deserve my time?" This build fills it. It uses two facts per app: how many people visit it (Cloudflare Web Analytics) and when he last shipped to it (the last GitHub commit). His retire test, in his words: "Barely anyone visits it and I haven't touched it in months."

## Goals
- Each app with enough data gets one call, or none:
  - **Grow:** 200 or more visits in the last 28 days.
  - **Keep updating:** 50 or more visits in the last 28 days, and no commit in 90 days.
  - **Retire:** fewer than 50 visits in the last 28 days, and no commit in 90 days.
  - **No call:** anything else, such as a quiet app he touched recently, which he is still building.
- An app is ready for a call once its first reported visit day is at least 28 days ago, so its 28-day window is full. Before that it counts as "not reporting visits yet".
- The card says plainly how far along the data is: how many apps report visits, and how many have a full 4 weeks.
- The thresholds (50, 200, 90 days, 28 days) are constants in one place, because Mo will revisit them after the first month of real numbers.

## Non-goals
- No change to the weekly email, the focus rules or the "Every app" groups. These calls are for a monthly decision, not a weekly alarm.
- No per-page analytics, events or referrers. Only the visit total per app.
- Pulse never acts on a call. It only suggests.
- Nothing on the public status page.

## Anti-goals
- A call made on partial data. An app with 10 days of visits must not show as "Retire".
- Treating "no analytics yet" as "no visitors". If an app has never reported, it gets no call.
- Any secret in logs or error messages. Both tokens travel in headers, never in URLs.

## Constraints
- Same as the project: no runtime dependencies, `node:https` via `src/http.ts` (never `fetch()`), erasable TypeScript, `node:test`, under 100 MB. Timestamps are epoch ms and days are UTC dates.
- The job runs on the Pi inside the existing daily insights job (`src/insights.ts`, 04:30, `MemoryMax=100M`).
- New settings go in `/etc/vexto-pulse/env`:
  - `CF_API_TOKEN`: Account → Account Analytics → Read.
  - `CF_ACCOUNT_ID`: not a secret, but kept with the token.
  - `GITHUB_TOKEN`: a fine-grained token for the `vextoapp` owner, all repositories, read-only Contents and Metadata, because some repos may be private.

  Mo adds them using the clipboard and sudo flow from v3. Each source is skipped with a log line when its settings are missing, as Sentry and PageSpeed are today.
- The app name is the storage key, as everywhere else in Pulse.

## Approaches
1. **Both readers in one build (picked by Mo).** Visits and commits arrive together, and the card fills in by itself as the migration adds the snippet to each app. The cost is that the Cloudflare reader can only be tested against an empty account until the first migrated app reports. The fix is to have the migration chat finish one app first, then compare Pulse's numbers with the dashboard before calling this done.
2. **GitHub now, Cloudflare later.** Rejected. Every rule needs visits, so the first build would show dates and make no calls, for two deploys.
3. **Read the Cloudflare dashboard by hand each month.** Rejected. It's the manual check Pulse exists to save.

## The design

### Data
- **`apps.json`:** an optional `repo` field holding the repository name under `vextoapp` (for example `"repo": "cashewapp"`). `loadApps` accepts it when it's a non-empty string and rejects any other type. The migration chat's report lines fill it in. Pulse reads visits by the hostname of the app's existing `url`, so no new field is needed for that.
- **New table `visits_daily (app TEXT, day TEXT, visits INTEGER, PRIMARY KEY (app, day)) STRICT`.** One row per app per UTC day that Cloudflare returned. Each run upserts the last 28 full UTC days, so late or revised numbers overwrite older ones. Rows are never deleted.
- **New table `job_runs (source TEXT PRIMARY KEY, ok_at INTEGER, error TEXT) STRICT`.** One row for `cloudflare`. `ok_at` is the last run that read Cloudflare without error. `error` is the latest failure, or null.
- **New table `last_commit (app TEXT PRIMARY KEY, committed_at INTEGER, checked_at INTEGER NOT NULL, error TEXT) STRICT`.** One row per app with a `repo`, replaced on every run. A failed run keeps the previous `committed_at` and sets `error`.

### Readers (pure parsers plus a thin fetch, like `sentry.ts`)
- **`src/cloudflare.ts`:** one GraphQL POST to `https://api.cloudflare.com/client/v4/graphql` with `authorization: Bearer <token>`. The query:
  ```graphql
  query ($account: String!, $from: Date!, $to: Date!) {
    viewer { accounts(filter: { accountTag: $account }) {
      rumPageloadEventsAdaptiveGroups(limit: 5000, filter: { date_geq: $from, date_leq: $to }) {
        sum { visits }
        dimensions { date requestHost }
      }
    } }
  }
  ```
  - The field names come from Cloudflare's Web Analytics GraphQL examples, but no official reference page could be found. **The first build step is to confirm them against the live schema** (introspection with Mo's token). If they differ, the step is to correct them and note the correction in the plan's ledger.
  - A response with `errors` is treated as a failure.
  - `parseVisits(json)` returns `Map<host, {day, visits}[]>`. 26 hosts × 28 days is well under the 5000-row limit.
  - Hosts are matched case-insensitively and exactly against `new URL(app.url).host`, with no stripping of `www`.
- **`src/github.ts`:** for each app with a `repo`, `GET https://api.github.com/repos/vextoapp/<repo>/commits?per_page=1` with `authorization: Bearer <token>`, `accept: application/vnd.github+json` and `x-github-api-version: 2022-11-28`. `parseLastCommit(json)` reads `[0].commit.committer.date` and returns epoch ms, or null for an empty list. GitHub answers an empty repository with HTTP 409, which the reader also treats as "no commits" (null with no error), not as a failure. The requests run one at a time. 26 requests are far under the rate limit.
  - The URL uses `encodeURIComponent(repo)`. Every app's repo lives under `vextoapp` (checked with `gh repo list`), so the owner stays fixed.
  - The API version header value gets confirmed against GitHub's current docs during the build.

### Calls (pure function in `src/usage-calls.ts`)
- `usageCall(visits28: number | null, firstDay: string | null, committedAt: number | null, now: number)` returns `'grow' | 'keep' | 'retire' | null`, plus a reason string for display.
  - **Not ready** (no reported visits, or a first day under 28 days ago): `null`, and the app is counted as "not reporting" or "still collecting".
  - **Stopped reporting** (it reported before, but has no visit rows in the last 14 days): `null`, with the reason "No visits reported for 2 weeks. Check the analytics snippet." A broken or removed snippet must not read as "nobody visits". It's 14 days, not 7, because a truly quiet app (under 2 visits a day) can go a week with none, and hiding a real Retire is the safer mistake (my call, set while planning).
  - **Stale numbers:** when the Cloudflare `ok_at` is more than 3 days old, or missing, **no app gets a call**. The card says the numbers are out of date, with the stored error. A few failed runs must not shrink the sums into false Retire calls.
  - **Grow:** `visits28 >= 200`. This holds even when the last commit is old. That's my call: an app people use this much deserves time either way. The line still shows its last commit, so a stale popular app is visible.
  - **Keep updating:** `50 <= visits28 < 200` and the last commit is more than 90 days ago.
  - **Retire:** `visits28 < 50` and the last commit is more than 90 days ago.
  - **No commit date** (no `repo`, or GitHub failed with no earlier date): only Grow can fire. Otherwise there's no call, and the line explains why.
- The 28-day sum covers the 28 full UTC days ending yesterday, which matches what the reader stores.

### The card (replaces the placeholder in `render-insights.ts`)
```
Retire, grow or keep updating
  Grow            Kata: 412 visits in 4 weeks, last commit 12 days ago
  Keep updating   Basil: 96 visits in 4 weeks, last commit 4 months ago
  Retire          Mulch: 12 visits in 4 weeks, last commit 5 months ago
  12 more apps have no call. 9 aren't reporting visits yet.
```
- The groups appear in the order Grow, Keep updating, Retire, sorted by visits within each group (high to low for Grow, low to high for the others), with one line on what each call means.
- A group with no apps is left out.
- When no app is ready yet, the card keeps today's honest "not enough data" state. The meter shows the share of apps reporting visits, followed by "N of 26 apps reporting visits. Calls start once an app has 4 weeks of visits."
- Escaping, styling and tokens follow the rest of the page. The page works at 375 px with no sideways scroll, in light and dark.
- The Reference section gains the four rules in one short paragraph.

### Job
`src/insights.ts` gets two more sections after Sentry, each in its own try/catch so one failure doesn't stop the others:
- Cloudflare: log `Cloudflare: N of 26 apps reporting visits`.
- GitHub: log `GitHub: N of M repos read`, plus a line per failure naming the app and the HTTP status, never the token.

## Decided during the builder check
- **Missing data vs real zero:** the stale-numbers and stopped-reporting rules above (my call).
- **Where `repo` values come from:** all 26 apps' repos are under `vextoapp`, but several names are ambiguous (for example `auratimer` vs `auratimer-2489ab40`, `basil` vs `basilrecipes`, `notesprout` vs `notesprout2`, `switchboard` vs `switchboardapp`). Some have no obvious repo at all (Lenny's Product Brain, SubTrack, Vexto, Mohammad Syed). So this build ships the `repo` support with no values, and Mo pastes the migration chat's report lines back to fill them in a small follow-up commit. No guessing.
- **One Cloudflare account:** a Web Analytics site added with the manual snippet doesn't need its domain on Cloudflare. The migration brief tells the chat to use one account for every app, so one `CF_ACCOUNT_ID` covers all 26.
- **Done comes in two stages:** (1) built, reviewed and deployed, with the schema confirmed and the readers running against real (possibly empty) data; (2) a sign-off check once the first migrated app reports visits, comparing Pulse's numbers with the dashboard. Stage 2 is a follow-up, not a blocker for deploying.

## After the migration (30 Nov)
- Web Analytics ended up as one site per domain (the free plan allows 10 manual sites). `vexto.app` covers every `*.vexto.app` app. The query already reads the whole account and splits by `requestHost`, so nothing changed there.
- `stackmark.dev` also has an older site that may double-count. Its site tag is ignored in `src/cloudflare.ts` until Mo deletes it.
- 15 apps report visits and have a `repo`. Cashew and NoteSprout use `cashewapp` and `notesprout2`, which hold their live code (the migration report said `cashew` and `notesprout`). Luna has no analytics by design, and the 11 apps still on Lovable or Bolt get it when they're revived. Until then they show as not reporting, never as zero visits.
- Ad blockers make counts run low, especially for Stackmark and DevVibe. Retire already needs both low visits and 90 days without a commit, so low counts alone never retire an app.

## Known limits (stated, accepted)
- **Visits are Cloudflare's estimates.** They come from sampled data, which is fine for telling "barely anyone" apart from "people use it".
- **PageSpeed's weekly run probably loads the beacon.** Lighthouse uses a real Chrome, so it likely adds about 4 visits per app every 4 weeks. That's small next to the 50 line.
- **Mo's own visits count.** There's no filter for them.
- **The migration resets the commit clock.** Adding the snippet is a commit, so no app can be "Retire" or "Keep updating" until about March 2027. Grow and the visit counts work as soon as 4 weeks of data exist.
- **An app with the snippet but zero visits ever** looks the same as one without the snippet. With the PageSpeed visits that should not happen in practice.

## Verification
- Unit tests for:
  - `parseVisits`: the fixture, an `errors` response, and upper-case hosts;
  - `parseLastCommit`: a normal response and an empty repo;
  - `usageCall`: each call, each boundary (49/50, 199/200, 90 days), not-ready and no-commit;
  - `loadApps` with `repo`;
  - the card's render states.
- Confirm the Cloudflare query against the live schema with Mo's token, and the GitHub call against one real repo.
- Stage 2 (follow-up, once one migrated app reports): a forced run stores its visits, and they roughly match the Cloudflare dashboard for the same days.
- Measure the RSS of the insights run (budget under 100 MB) and check the page at 375 px, in light and dark.
- Code-simplifier, web-design-guidelines, /code-review and /security-review, then deploy with Mo's go-ahead.

## Left to the builder
- Exact copy for the reason lines and the reference paragraph, in the page's existing voice ("you", plain words).
- How "4 months ago" is phrased: days under 60, months after that.
