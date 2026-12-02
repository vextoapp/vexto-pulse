# Vexto Pulse

Uptime monitor and public status page for the [vexto.app](https://vexto.app) portfolio. It runs 24/7 on a Raspberry Pi 3B+.

Every 5 minutes it checks each app's HTTP status, response time and TLS certificate expiry, stores the result in SQLite and serves a status page at `status.vexto.app`.

- **Status page** (`/`): written for non-technical visitors. A headline that names any app with a problem, a heartbeat line with one beat per app (a flat red line means down), apps grouped by category with a one-line description and a 30-day bar, details on tap, and recent problems written as sentences. Light and dark mode, mobile-friendly, no requests to other sites (the Geist font is served from the Pi).
- **30-day bars:** each UTC day is green (no outage), amber (under 30 minutes of outage), red (30 minutes or more) or grey (not tracked yet). Single blips never count.
- **Pulse offline:** when 3 or more apps fail in the same run, Pulse also checks a neutral site (Cloudflare). If that fails too, the problem is Pulse's own internet, so the run isn't stored against any app and the page notes it.
- **JSON** (`/api/status`): the same data, for future versions.
- **Incidents:** 2 or more failed checks in a row open an incident. It closes at the next successful check, with its start, end and duration recorded. If Pulse wasn't checking for more than 10 minutes before that success (the Pi was off), it closes at the last failure Pulse saw instead, so the page never claims more downtime than Pulse observed. A single failed check shows as "Failed last check" but isn't an incident.
- **Retention:** raw checks are kept for 90 days. Daily rollups (checks, successful checks, average ms per app per UTC day) are kept forever.

## How it works

| Part | What it is |
| --- | --- |
| `apps.json` | The apps to monitor: `name`, `url`, `category` (the group on the page) and a one-line `description` |
| `src/checker.ts` | One run: check all apps, store results, update incidents, refresh rollups, prune. Started every 5 minutes by a systemd timer, then exits |
| `src/server.ts` | Small `node:http` server for the page and the JSON |
| `src/incidents.ts` | The incident rule, as a pure function with tests |
| `src/insights.ts` | Daily job for PageSpeed scores and Sentry error counts (see [Insights](#insights-v2)) |
| `data/pulse.db` | SQLite via the built-in `node:sqlite` (created on first run) |

There are no runtime dependencies. TypeScript compiles to `dist/` with `tsc`.

**Memory.** The web server measures about 63–71 MB RSS on the Pi, and `cloudflared` adds about 40 MB. The units set `MemoryMax=100M`, but Raspberry Pi OS boots with `cgroup_disable=memory`, so systemd does not enforce that cap there. The checker peaks at about 64 MB but only lives for 1–2 seconds every 5 minutes. Two choices keep this low: production runs compiled JavaScript (running `.ts` directly costs about 25 MB more per process), and checks use `node:https` instead of `fetch()` (`fetch` costs about 50 MB more).

## Run it locally

Needs Node 24.6 or newer (Node 26 LTS on the Pi).

```bash
npm install
npm run build
npm run check     # run the checker once; run it again to see incidents open
npm start         # http://127.0.0.1:3000
npm test          # incident logic tests
```

Environment variables: `PORT` (default `3000`), `HOST` (default `127.0.0.1`), `PULSE_DB` (default `data/pulse.db`), `PULSE_APPS` (default `apps.json`).

## Add an app

Add an entry to `apps.json`, commit and push, then run `./deploy.sh` on the Pi.

```json
{ "name": "Stackmark", "url": "https://stackmark.dev", "category": "Flagship products", "description": "A searchable directory of AI building blocks" }
```

`name` must be unique. It's the key the checks are stored under, so renaming an app starts a fresh history. `repo` is optional: the app's GitHub repository name under `vextoapp`, used for its last-commit date (see [Insights](#insights-v2)).

## Raspberry Pi setup

These steps assume a Raspberry Pi 3B+ with **Raspberry Pi OS Lite (64-bit)**, a user called `pi`, and the repo at `/home/pi/vexto-pulse`. If your username is different, see step 5.

**1. Flash and boot.** Use Raspberry Pi Imager and choose *Raspberry Pi OS Lite (64-bit)*. In the Imager settings, set a hostname (for example `pulse`), your username and password, Wi-Fi if needed, and enable SSH. Boot the Pi, then:

```bash
ssh pi@pulse.local
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y git
```

**2. Install Node.js 26 LTS** from NodeSource:

```bash
curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # v26.x
```

**3. Clone and build:**

```bash
cd ~
git clone https://github.com/vextoapp/vexto-pulse.git
cd vexto-pulse
npm ci
npm run build
mkdir -p data
npm run check   # one manual run to confirm it works
```

**4. Install the systemd units:**

```bash
sudo cp deploy/vexto-pulse-* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now vexto-pulse-web vexto-pulse-checker.timer vexto-pulse-insights.timer
```

The insights timer needs `/etc/vexto-pulse/env` first (see [Insights](#insights-v2)). Without it, each run skips PageSpeed and Sentry, and the rest keeps working. The checker reads the same file for alert emails (see [Alerts](#alerts-v4)); without it, checks run as usual and nothing is emailed.

Check it:

```bash
systemctl list-timers vexto-pulse-checker.timer
journalctl -u vexto-pulse-checker -n 20     # checker output
curl -s http://127.0.0.1:3000/api/status | head -c 300
```

**5. Different username or path?** Replace `pi` and `/home/pi/vexto-pulse` in the three unit files before step 4. For example, for user `mo`:

```bash
sed -i 's#/home/pi/#/home/mo/#g; s#^User=pi#User=mo#' deploy/*.service
```

**6. Deploy updates** from the Pi:

```bash
cd ~/vexto-pulse && ./deploy.sh
```

This pulls, runs `npm ci`, builds and restarts the web server. The checker timer is paused during the build (a check already running finishes first) and starts again afterwards, even if the build fails. If you change the unit files, repeat step 4.

### Make it public at status.vexto.app

The server only listens on `127.0.0.1`, so nothing on your home network is exposed. It's published through a **Cloudflare Tunnel**: an outbound connection from the Pi to Cloudflare, with no router port forwarding. It needs the `vexto.app` DNS zone on Cloudflare.

1. On the Pi, install `cloudflared` from Cloudflare's apt repository ([downloads page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)).
2. In the Cloudflare dashboard, go to Zero Trust → Networks → Tunnels and create a tunnel (`vexto-pulse`, type Cloudflared).
3. Cloudflare shows an install command with a token. Run the "install as a service" version on the Pi, so it starts on boot:

   ```bash
   sudo cloudflared service install <TOKEN>
   ```

   Keep the token private; anyone with it can run your tunnel.
4. In the tunnel, add a published application: subdomain `status`, domain `vexto.app`, service `http://127.0.0.1:3000`. Cloudflare creates the proxied DNS record itself.

Check it: `systemctl status cloudflared`, and the tunnel shows one healthy connector in the dashboard.

## Insights (v2)

A private page at `/insights` is your owner view. It talks to you and says what to do next:

- **The headline and "Do this first":** this week's focus from the newest weekly digest, with 2–3 concrete steps and what "done" means. Nothing is shown here before the first Monday summary.
- **How the week went:** the weekly summary as a card, with a week picker. Picking an older week changes only this card.
- **Every app, with your next step,** in three groups:
  - **Fix:** the app broke one of the digest's focus rules (before the first digest, the reasons below).
  - **Set up error tracking:** no Sentry project is linked.
  - **Healthy:** nothing to do.

  Open an app to see its uptime, the four PageSpeed scores and errors, plus short notes. The notes cover uptime between 99% and 99.5%, speed under 80, best practices or SEO under 100, and missing or failed PageSpeed. They never change the focus.
- **Retire, grow or keep updating:** a call for each app from its Cloudflare Web Analytics visits over the last 4 full weeks and its last GitHub commit:
  - **Grow:** 200 or more visits.
  - **Keep updating:** 50 to 199 visits, and no commit for 90 days.
  - **Retire:** fewer than 50 visits, and no commit for 90 days.

  An app needs 4 full weeks of visits before it gets a call. One that reported before but has had no visits for 2 weeks is flagged to check its snippet. If Cloudflare hasn't been read for 3 days, every call is paused. These calls never touch the weekly email or the focus. The thresholds are constants at the top of `src/usage.ts`.
- **Outages:** every outage from the last 30 days, each with a box for one sentence about what happened (up to 200 characters). Saving it shows the note under that outage on the public status page and in `/api/status`. The alert emails link straight to it.
- **Reference:** what each number means, and the focus rules.

The older "reasons" list still feeds the Fix group before a digest exists. An app has a reason when it has any errors this week, performance below 50, accessibility below 90, uptime below 99%, or a certificate expiring within 14 days.

Both pages serve the pulse icon as `/favicon.svg` and `/apple-touch-icon.png`, plus a web manifest (`/manifest.webmanifest`), so they can be added to a phone's home screen.

`src/insights.ts` runs daily at 04:30 (`vexto-pulse-insights.timer`). Each run pulls Sentry, the last 28 days of Cloudflare visits and the last commit of every app with a `repo`; PageSpeed runs for every app when the last successful run is 6 or more days old, and in between retries only the apps whose last run failed. Run it by hand with `npm run insights` (set `PULSE_FORCE_PAGESPEED=1` to rerun PageSpeed early).

**Secrets.** The job reads them from `/etc/vexto-pulse/env`, owned by root with mode 600:

```bash
sudo mkdir -p /etc/vexto-pulse
sudo install -m 600 /dev/null /etc/vexto-pulse/env
sudo nano /etc/vexto-pulse/env
```

```ini
PAGESPEED_KEY=...
SENTRY_TOKEN=...
SENTRY_ORG=vexto-apps
SENTRY_HOST=de.sentry.io
CF_API_TOKEN=...
CF_ACCOUNT_ID=...
GITHUB_TOKEN=...
```

- **PageSpeed key:** Google Cloud console → enable the PageSpeed Insights API → Credentials → create an API key and restrict it to that API.
- **Sentry token:** Sentry → User settings → Personal tokens, with scopes `org:read` and `project:read` only.
- **Cloudflare token:** My Profile → API Tokens → Create Token → Custom, with the permissions Account → Account Analytics → Read (your account only) and Zone → Analytics → Read (the zone of any `requests` app, here `vexto.app`). `CF_ACCOUNT_ID` is on the account's overview page. Every app's Web Analytics site must be in this one account.
- **GitHub token:** Settings → Developer settings → Fine-grained tokens, resource owner `vextoapp`, all repositories, with the permissions Contents: Read and Metadata: Read.

A missing key or token skips that source; the rest still runs.

**Linking visits and commits.** Visits match an app by the hostname of its `url`. Web Analytics sites are per domain: the `vexto.app` site covers every `*.vexto.app` app, and the other domains have one site each. Pulse reads every site in the account and splits visits by hostname, so hosts that aren't in `apps.json` (such as `localhost` test runs) are ignored. An old site can be ignored by its site tag in `src/cloudflare.ts` (`IGNORED_SITES`). An app not yet moved off Lovable shows as not reporting and never gets a call. An app with no analytics by design (Luna) sets `"requests": true` in `apps.json`: it's left out of the visit counts, and the card shows its Cloudflare request count for the same 4 weeks as information only, never a call. Ad blockers hide some visitors, especially tech audiences, so read the numbers as a comparison between apps, not exact counts. Commits come from the optional `repo` field in `apps.json`: the repository name under `vextoapp`, for example `"repo": "cashewapp"`. An app without `repo` can still get Grow, but never Keep updating or Retire.

**Linking Sentry projects.** An app links to the Sentry project whose slug is its name in lower case with apostrophes dropped and spaces and other punctuation turned into hyphens: `PageTurn` → `pageturn`, `Lenny's Product Brain` → `lennys-product-brain`. Apps without a match show "not set up".

**Keep it private.** The page has no login of its own. Protect it with Cloudflare Access (free for up to 50 users): Zero Trust → Access → Applications → Add → Self-hosted, domain `status.vexto.app`, path `insights`, with a policy that allows only your email address (one-time PIN login). Check it from a private window: `/insights` should ask you to log in, and `/` should not.

## Weekly digest (v3)

Every Monday at 07:00 (the Pi's time zone, Australia/Sydney), `src/digest.ts` sums up the previous Monday–Sunday week and emails it with Resend. The same summary, stored as sent, appears on `/insights` ("How the week went") with a week picker, and its focus leads the page.

**What it contains:**
- **A verdict:** a good, mixed or rough week, with uptime, outages and errors.
- **Last week's focus, checked:** whether it's done (with before → after numbers) or still open.
- **One focus,** plus up to 2 more items worth a look.
- **What changed:** outages, big speed changes, PageSpeed moves, error swings, newly linked Sentry projects.
- **Needs attention** and **an 8-week uptime trend.**
- **Usage (Lighthouse):** each app's visits, North Star and agent calls with the change on the week before, read from [Lighthouse](https://github.com/vextoapp/lighthouse-analytics) on the same Pi (`LIGHTHOUSE_URL`, default `http://127.0.0.1:3100`). Left out if Lighthouse doesn't answer within 5 seconds.

**How the focus is picked,** most severe first:
1. an outage of 30 minutes or more
2. errors rising (5 or more, and at least double last week)
3. uptime below 99%
4. a certificate expiring within 14 days
5. weak or falling PageSpeed (performance below 50, accessibility below 90, or down 10 points)
6. average response at least 2× slower and at least 2 seconds

A digest is frozen once it has been emailed. A failed send is retried with the same stored copy on the next run.

Setup: add these to `/etc/vexto-pulse/env` (a Resend API key with sending access only, restricted to vexto.app):

```
RESEND_API_KEY=re_...
DIGEST_TO=you@example.com
```

Then copy `deploy/vexto-pulse-digest.*` to `/etc/systemd/system/` and run `sudo systemctl enable --now vexto-pulse-digest.timer`.

Run it by hand:

```bash
npm run digest                                         # last completed week
PULSE_DIGEST_DRY=1 npm run digest                      # print the email text; stores and sends nothing
PULSE_DIGEST_WEEK=2026-11-16 npm run digest            # a past week, by its Monday (never re-sends an emailed one)
```

## Alerts (v4)

The checker emails you when an outage opens (2 failed checks in a row, so 5 to 10 minutes after an app breaks) and again when it closes, with how long it lasted. It uses the same Resend settings as the weekly digest (`RESEND_API_KEY`, `DIGEST_TO`, `DIGEST_FROM`), read from `/etc/vexto-pulse/env`.

- One email per kind per run: if several apps go down together, one email lists them all.
- If an outage ends before its "down" email got through, you only get the "back up" one.
- A failed send is logged and retried on the next run. It never affects checks, outages or uptime.
- Outages from before v4, and apps no longer in `apps.json`, are never emailed.

## Experiments (v5)

`/insights` has an Experiments section. Record a change to an app, what you expect, the number to watch and the day of the change (today, or up to 7 days back). It shows straight away on the public page `/experiments`, marked "measuring".

- **Numbers:** response time, uptime, the four PageSpeed scores, errors (apps with Sentry) and visits (apps with Web Analytics).
- **Windows:** up to 28 days before the change and 28 days after. The change day itself counts for neither.
- **A real change** needs to beat normal noise. The thresholds are constants at the top of `src/experiments.ts`:
  - response time 20%;
  - uptime 0.5 points;
  - PageSpeed 10 points;
  - errors 30% and at least 5 over 4 weeks;
  - visits 20% and at least 10 over 4 weeks.
- **Verdict:** the nightly insights job decides on day 29: Worked, No clear change, Got worse, or Not enough data (each side needs 14 days, or 2 PageSpeed runs). It waits up to 7 more days if Cloudflare failed that night or the after side is short.
- **Locked:** once decided, the verdict and its numbers never change, and the experiment can't be deleted. Failures stay published.

## Roadmap

- **v1, is it alive** (built): checks every app every 5 minutes, public status page.
- **v2, is it good** (built): weekly PageSpeed scores and daily Sentry error counts on a private insights page.
- **v3, what should I do** (built): a Monday email with one suggested focus, also kept week by week on `/insights`.
- **Usage** (built, collecting data): a retire, grow or keep updating call per app from Cloudflare visits and the last GitHub commit, plus request counts for Luna. The first calls appear once apps have 4 full weeks of visits, around 28 December 2026.
- **v4, tell me when it breaks** (built): an email through Resend when an outage starts and another when it ends, with how long it lasted. Plus a one-line note you can add to an outage on `/insights`, shown on the public status page (see [Alerts](#alerts-v4)).
- **v5, did it work** (built): an experiment log. Record a change to an app, what you expect, and the number to watch. Pulse compares the 4 weeks before with the 4 weeks after and locks a verdict, shown publicly at `/experiments` (see [Experiments](#experiments-v5)).
- **Later:** a public changelog from GitHub commits, and roadmap scoring from real visit numbers.
