# v4: tell me when it breaks

## Why
Pulse records outages but tells nobody. Mo finds out from the status page or Monday's email, which can
be days late. v4 emails him when an outage starts and when it ends. It also lets him add one plain
sentence about what happened, which visitors see on status.vexto.app. That's how good products talk to
users when something breaks, and it's part of the portfolio story.

## Goals
- An email within one checker run of an outage opening (5–10 minutes after the app breaks), and one when it closes.
- A one-line note per outage, written from a phone, shown publicly.

## Non-goals
- No phone push, SMS, Slack or any channel other than email.
- No alerts for single failed checks ("isn't responding"), PageSpeed, Sentry or certificates.
- No quiet hours, snoozing, per-app settings or a second recipient.
- No editing outage times. Only the note can be changed.

## Anti-goals
- A failed email must never stop or slow the checks, open or close an outage, or change uptime.
- No email storms: one shared cause (a Railway outage) must not send one email per app.
- No email for outages that are already open or closed when v4 is deployed, or for apps no longer in `apps.json`.
- The note form must not be reachable or usable by anyone but Mo.

## Constraints
The project rules in `CLAUDE.md` apply: no runtime dependencies, `node:https` through `src/http.ts`
(no `fetch()`), erasable TypeScript, `node:test`, epoch-ms timestamps, and under 100 MB per process.

## Approaches
- **A. The checker sends the emails at the end of each run (picked).** The checker already decides
  when an outage opens and closes, so the email goes out in the same run. An email that fails is
  retried on the next run. This is the smallest change: one module plus the Resend key for the checker.
- **B. A separate alert job every minute that watches the incidents table.** It keeps email apart from
  checking, but adds another service and timer, and emails arrive up to a minute later. The extra
  parts don't buy anything at this scale.

Note entry: **a form on the private `/insights` page (picked)**, linked from the email. It works from
a phone and is already behind Cloudflare Access. A Mac-only command was the alternative, rejected
because the note is best written when the "back up" email arrives.

## Design

### Data
New nullable columns on `incidents`:
- `open_alert_at INTEGER`: when the "down" email was sent.
- `close_alert_at INTEGER`: when the "back up" email was sent.
- `note TEXT`: at most 200 characters.

Add the columns only if they're missing (check `PRAGMA table_info`). In the same migration, set both
alert columns to the migration time on every existing row, so nothing that predates v4 is ever emailed.

### Sending (checker)
- After the transaction commits, the checker looks for outages that still need an email, for apps
  in `apps.json` only:
  - **Down:** open, with no `open_alert_at`.
  - **Back up:** closed, with no `close_alert_at`.
- It sends **at most one email per kind per run**, listing every app in it:
  - Down subject: "Kata is down", or "Kata and Cashew are down", or "3 apps are down".
  - Back-up subject: "Kata is back up after 25 minutes", or "2 apps are back up".
- **Skipped down email:** if an outage closes before its down email was sent (for example, Resend was
  failing), it gets only the back-up email, which says when it started and how long it lasted. Its
  `open_alert_at` is set at the same time.
- **Each app line** gives:
  - the app name;
  - when the outage started, in Sydney time (the Pi's time zone);
  - the last error, from the newest *failed* check inside the outage, such as "timeout" or "HTTP 502"
    (on a back-up email the latest check is a success, so it has no error);
  - for back-up emails, the duration, in the same words the status page uses.
- **Links:** each email links to the app and to `https://status.vexto.app/insights#outage-<id>`.
- **Mechanics:**
  - Resend as the Monday email uses it: `RESEND_API_KEY`, `DIGEST_TO`, `DIGEST_FROM`.
  - One attempt per run, with a 15-second timeout.
  - The idempotency key is built from the sorted outage ids and the kind, so a retry never doubles up.
- **After the attempt:**
  - On success, the alert columns for those outages are set.
  - On failure, the error goes to the log, and the next run retries.
- **No key:** if `RESEND_API_KEY` or `DIGEST_TO` is missing, the checker logs once per run and sends
  nothing. Checking carries on unchanged.
- **Pulse offline:** a run that's stored as offline already stops early, so it sends nothing.
- **Service file:** `deploy/vexto-pulse-checker.service` gains `EnvironmentFile=-/etc/vexto-pulse/env`.
  That's a unit change, so the deploy needs the README's "repeat step 4" (copy the units and reload).

### Note form (`/insights`)
- **A new "Outages" section** lists the incidents from the last 30 days, newest first, for apps in
  `apps.json`. Each row has:
  - `id="outage-<id>"`;
  - the app name, when it started and how long it lasted (or "ongoing");
  - a form: one text input (maxlength 200) holding the current note, and a Save button.
- **The server accepts `POST /insights` only**, with the same raw-path check as the GET, so it stays
  under the existing Access rule. Every other path still answers 405 to a POST.
- **The POST is rejected with 403 unless the `Origin` header is `https://status.vexto.app`.** Local
  previews may set an allowed origin through an env variable.
- **Body:** `application/x-www-form-urlencoded`, read up to 2 KB (anything longer gets 413), with the
  fields `id` and `note`. The note is trimmed and has control characters and line breaks removed.
  - Over 200 characters gets 400.
  - An empty note clears it.
  - An unknown `id` gets 404.
- **On success:** `303` to `/insights#outage-<id>`.
- The web server already has write access to `data/`.

### Public page
- **"Recent problems":** an incident with a note shows it under the sentence, escaped, as plain text.
- **`/api/status`:** each incident gains `note: string | null`.

### Cleanup
The "Oswathi" incident (open since 26 Nov, from before the app was renamed Uswati) is closed by the
same migration. It's set to end at its last check, and its alert columns are set. It already doesn't
show publicly, because `status.ts` filters to apps in `apps.json`.

## Calls made without Mo (check these)
- **Flapping is accepted.** An app that keeps failing and recovering sends a down and back-up pair
  each time. Only one outage has happened so far, so there's no snoozing until that proves a problem.
- **The migration has to be safe to repeat.** Both the web server and the checker call `openDb`, so
  it may run twice at once. Adding a column that already exists must be harmless, and the Oswathi
  cleanup touches only rows still open for that app.
- **Sending happens after the checker's transaction commits and before the database is closed.**
  Today `finally` closes the database, so that order changes.

## Left to the builder
- Module and function names, and where the Outages section sits on `/insights`. Near the top makes sense.
- Email HTML styling. Match the digest email.
- Test structure. Pure functions for "what to send" and the subject wording, so they're unit-tested
  without the network.
