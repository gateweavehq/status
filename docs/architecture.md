# Architecture

Gateweave Status is one Cloudflare Worker with one D1 database. This page describes what the code
does today.

## Checks and the minute's work

The Cron Trigger in `wrangler.jsonc` runs every minute (`* * * * *`). The scheduled handler in
`src/index.ts` starts the service checks and the error watch side by side. A failed error watch
does not stop checks, or the other way around.

`SERVICES` in `wrangler.jsonc` lists the services in the order the page shows them. Gateweave
Cloud's, in `env.cloud`, are Website, ID, Track, Agents, Guard, Mail, Growth, Docs, PulseGate and Track demo. Each entry has an HTTPS URL and may name an expected status, text that
must occur in its answer, and a Track team. `src/config.ts` checks the entries before use.

An entry with `"public": false` is checked, alerted on and filed, but no public answer mentions it. It
may set `everyMinutes` and `downAfter`. `dueServices` in `src/monitor.ts` picks the services of a
minute: every public one first, then the others whose turn it is. Those with the same interval are
spread over its minutes by their place in the list. At least one service is public, so every minute
has a check; the run that finds a minute already checked and `/api/fresh` both rely on that.

More such services can come from the secret `HIDDEN_SERVICES` (`hiddenServicesOf`), which keeps them out
of `wrangler.jsonc`. Only `tick` reads it and joins it to `SERVICES`; no public answer does. If it can't
be read, the run does its work for `SERVICES`, writes the page, and then fails.

`src/check.ts` fetches each URL with a 10-second limit. It expects 200 unless the service says
otherwise. Redirects are checked as answers, not followed. If `contains` is set, it reads up to
64 KiB and checks for that text. A failed check is tried once more after two seconds. The result
keeps the status, duration and a short error, never the answer's body. The checks run together.
If a failed answer is JSON with a `jobs` list, the names of the late and failed jobs stay in memory
for the alert mail of the same run, and nowhere else.

`src/monitor.ts` skips a minute already in D1, saves the results and updates each service's state.
It then sends due alerts and files incidents in Track. Each hour it removes check results older
than seven days.

## Incidents and alerts

Two failed checks in a row take a service down, or as many as its `downAfter` says. The outage
starts at the first failed check and ends at the first of two passing checks in a row. Five passing but slow checks in
a row, each taking more than three seconds, open a separate slow incident from the first slow check.
Three quick checks close it. An outage ends a slow incident, and the outage's alert takes over. An outage or slow incident of a
service that is no longer in the settings is ended by the next run and nothing new is filed. If its
start was mailed, one mail says it is no longer checked, and an issue it has gets that as its comment.
One last checked over a day before ends quietly.

`src/manual.ts` is the signed `POST /api/manual` endpoint for entries a person writes: a manual
incident, open until a second call ends it, or a maintenance window with a start and an end. The same
call removes a window that has not started, or ends a running one early. A manual
incident makes its service down on the page however the checks answer; maintenance never does. A post
with a `requestId` is kept once: a unique index holds the id, and a repeat answers with the first
entry. A service that isn't public is refused like an unknown one.

`src/alerts.ts` emails the start and recovery through the `EMAIL` binding when `ALERT_TO` is set.
A run claims an alert with a conditional update before sending it, and records when it went, so one
is sent once. A refused send frees the claim and is retried on later minutes for up to three days.
Two or more incidents that ended with nothing sent about them go as one summary. The error watch logs
how many of its alerts could not be sent, and how many it gave up after three days. A failed mail is
logged with its rows and a fixed word for why: Email Service's `E_` code, `settings` or `no-code`.
A claim left by a lost answer or a cut-off run is taken over once after ten minutes; then it is
logged as unconfirmed. The page still shows incidents without email settings.

With Track settings, `src/track.ts` files an outage at once and a slow incident after 15 minutes.
Gateweave Cloud's configuration (`env.cloud`) files into the `gateweave` workspace. A service's
`team` sets its team: ID, TRK, AGT, GRD, MAIL or MMO; Website uses the default `WEB`. Track demo
uses TRK. The template's top level sets no Track workspace, so nothing is filed. The issue carries
an incident marker and stays open when the incident ends. Status adds one end comment; a person
closes the issue with the cause. Filing runs after email and catches its own failures. It retries
with a growing wait for up to three days and stores its progress on the incident row.

What the error watch finds has no incident, so when a new alert of it can't be mailed, `src/track.ts`
files one issue for that UTC day, with the code and the alerts' rows. It needs the Track settings and
`ALERT_TO`. Alerts that were already waiting start no issue. The day's mark is a row of
`error_alert` with the key `track:unsent-alerts`, which is never mailed.

Every 15 minutes, `src/errors.ts` also asks Cloudflare analytics about 5xx answers on configured
hosts and failures of configured Workers and their Durable Objects. It checks a 15-minute window
that ended two minutes earlier, and reads the whole previous window again in minute buckets. A
bucket is attributed to its own window and merged with what earlier reads saw, so late analytics
count once. The current threshold is ten events and 5% of requests.
HTTP totals and failures use Cloudflare's `requestSource: "eyeball"` to measure responses sent
to visitors. Internal Cache API misses can appear as 504 in the wider dataset. Visitor buckets and
alert keys keep their own history, and legacy HTTP findings are retained for review through their
original retention period. The first visitor finding can alert inside the legacy key's quiet time.
A Durable Object's response stream disconnects are not counted. Its caller is always one of our
Workers, and Cloudflare counts that Worker closing the stream as a disconnect of the object. The
Agents SDK's MCP servers, such as Growth's, make one for every request they answer. A Worker that
fails while reading counts among its own invocations. A Worker's execution errors and response
stream disconnects use separate keys. If neither crosses the
threshold on its own but their total does, a mixed finding uses its own key. Each key that alerted
stays quiet for six hours. A mail cut off in the middle is sent once more after ten minutes, then
logged as unconfirmed. An answer without the account or the zone is a failed read, not a quiet
window. Existing alerts keep their history, and a split category may alert once
during the transition even if a recent combined alert went out.

## What D1 stores

The append-only migrations in `migrations/` define:

- `check_result`: each service's result for a minute, kept for seven days.
- `daily`: each service's UTC daily check count, failure count and total duration, kept for good.
- `service_state`: the last state, failure streak, times and last short error.
- `incident`: outage, slow, manual and maintenance start and end times, alert times, and Track issue
  and retry progress. Only outages and slow incidents are filed in Track; maintenance is never emailed.
- `error_alert`: error-watch findings, queued deliveries and send times, kept for 90 days.
  A refused send is retried for three days, including after its analytics window has passed.
  A send whose reservation remains after an interruption needs reconciliation before another attempt.
- `error_watch_bucket`: minute buckets the error watch has already counted, kept only while the
  overlapping rereads need them.

No checked service's response body is stored.

## Page and API

`src/status.ts` starts from the public services (`publicServicesOf`) and its queries name only those,
so no other service's rows are read for an answer. It reads D1 for current states, the last 90 UTC
days of counts, and up to 20 incidents for configured services that were open at some time in the last 30 days. Open incidents come first; the query
also counts all eligible incidents as `incidentTotal` before the cap. A service with no check in
five minutes is `unknown`. `src/page.ts` renders the HTML on the server. It loads no outside script,
font or image and reloads every minute.

`src/index.ts` serves `GET` and `HEAD` for `/`, `/api/status` (the same data as JSON),
`/api/fresh` and `/favicon.svg`, and the signed `POST /api/manual` above. `/api/fresh` is for a monitor outside Cloudflare, which reads only
the status code: 200 while the newest check of any service is at most `STALE_MS` old, 503 after
that or before any check, with one line of text saying which, and `Cache-Control: no-store`. The page and JSON use `Cache-Control: no-cache`, so they are checked again rather
than served as stale status. The favicon is public and cached for one day. The page has a content
security policy that allows its inline styles and its own image only.
