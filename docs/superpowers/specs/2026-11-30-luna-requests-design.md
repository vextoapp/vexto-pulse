# Luna's request counts on the usage card (short design)

## Why
Luna has no Web Analytics by design: its privacy promise is no analytics. Mo still wants a sense of whether anyone uses it. Cloudflare proxies luna.vexto.app, so it counts every request at the edge with no script and no cookies.

## Decided
- **Information only.** Luna gets one line on the "Retire, grow or keep updating" card and never a call. Requests count every hit (pages, files, bots), so they are far higher than visits and can't be compared with other apps.
- **Which apps:** an optional `"requests": true` in `apps.json`, set for Luna only. These apps are left out of the visit counts ("N of 25 apps reporting visits"), because they will never report visits.
- **Data:** the GraphQL dataset `httpRequestsAdaptiveGroups` on the app's zone, filtered by `clientRequestHTTPHost`, counted per UTC day. The zone is found by listing the zones the token can see and picking the one whose name the host ends with, so no zone setting is needed. The window is the same 28 full UTC days as visits. Cloudflare keeps 31 days, and one query may span 30, so the first run fills all 4 weeks at once.
- **Permission:** the Pulse token now also has Zone → Analytics → Read for vexto.app (added 30 Nov, confirmed live).
- **Storage:** a new table `requests_daily (app, day, requests)`, upserted each run, like `visits_daily`.
- **Failure:** reading requests has its own try/catch. A failure logs a line and leaves visits untouched. The line is simply missing until the next good read.
- **Copy:** "Luna has no analytics, by design: 2,257 requests in 4 weeks. Requests count every hit, including bots and page files, so read this as a rough level of traffic, not visits." It is shown in every card state except "out of date", and only when there are rows.

## Approaches
1. **The zone analytics dataset (picked).** It needs no change to Luna and no script, and the token was widened by one read permission.
2. **Web Analytics on Luna.** Rejected: it breaks Luna's promise.
3. **Logs from Luna's host.** Rejected: that's a new integration for one app.
