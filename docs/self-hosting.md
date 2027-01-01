# Self-hosting

Gateweave Status runs as one Cloudflare Worker with a D1 database. The top level of
`wrangler.jsonc` is a template: every value that belongs to you is a placeholder or a commented
example, and it is what `bun run deploy` deploys. Gateweave Cloud's own page is the named
environment `cloud` in the same file, and `bun run deploy:cloud` deploys that one (see
[Gateweave Cloud's own deployment](#gateweave-clouds-own-deployment)). The file names no Cloudflare
account and no zone. Your account is the one you are logged in to, or `CLOUDFLARE_ACCOUNT_ID` in the
environment.

## What you need

- A Cloudflare account, and a domain on it for the page.
- Node.js 26 and Bun 1.5.0.
- Optional: Cloudflare Email Sending on a domain you own, for email alerts.
- Optional: a Track workspace and an agent member's key, for incident issues.

## First deploy

1. Install and log in:

   ```sh
   bun install --frozen-lockfile
   bun run wrangler login
   ```

   `bun run` runs the exact Wrangler version pinned by the repository.

2. Create the database and put the id it prints in `d1_databases[0].database_id`:

   ```sh
   bun run wrangler d1 create status
   ```

3. Edit `wrangler.jsonc`: replace the route, the sender in `send_email` and `ALERT_FROM`, and
   `SERVICES`. Set the optional settings below you want.
4. Set the secrets you need (see Secrets), then deploy:

   ```sh
   bun run deploy
   ```

   `bun run deploy` applies the D1 migrations to the remote database, then deploys the Worker, so
   the cron never meets an older schema. Run it again for every update.

5. Open your page. The first check runs within a minute.

`bun run verify` runs the repository's checks (Biome, the type check and the tests) before a deploy.

## Settings

Plain settings go in `vars` in `wrangler.jsonc`. Only `SERVICES` is required.

| Setting            | What                                                                                                                          | Without it                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `SERVICES`         | The services to check, below                                                                                                  | The Worker does not run               |
| `PAGE_NAME`        | The page's name: its title, heading and what alerts and issues sign with                                                      | "Status"                              |
| `PAGE_DESCRIPTION` | The page's description, for search results and link previews                                                                  | A neutral sentence                    |
| `PAGE_URL`         | The page's own address. Alerts and issues link to it and the checks' user agent names it                                      | No link, user agent `StatusMonitor/1` |
| `HOME_URL`         | Where the heading and the footer link, such as your site                                                                      | No link                               |
| `ALERT_FROM`       | The sender of alert email, such as `Status <status@example.com>`; its address must be in `send_email`. Needed with `ALERT_TO` | No alert email; each run logs it      |
| `ERROR_WATCH`      | The error watch, below                                                                                                        | Off                                   |
| `TRACK_URL`        | Track's address, such as `https://track.example.com`                                                                          | Nothing is filed                      |
| `TRACK_WORKSPACE`  | The Track workspace's slug                                                                                                    | Nothing is filed                      |
| `TRACK_TEAM`       | The Track team's key for issues, unless a service names a `team`                                                              | Nothing is filed                      |
| `TRACK_LABELS`     | Label names for each issue, comma-separated; they must exist                                                                  | No labels                             |

## Secrets

Set each with `bun run wrangler secret put NAME`. For local runs keep them in `.dev.vars`,
which Git ignores. There is no example file.

| Secret                                    | Purpose                                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ALERT_TO`                                | One address or a comma-separated list for incident and error-watch email. Without it, incidents show only on the page.                                       |
| `ANALYTICS_TOKEN`                         | Reads Cloudflare analytics for `ERROR_WATCH`: Account Analytics Read on its account, Analytics Read on its zone.                                             |
| `ERROR_WATCH_ACCOUNT`, `ERROR_WATCH_ZONE` | The account's and the zone's ids for `ERROR_WATCH`, needed when it leaves `account` and `zone` out (then the scheduled run fails every minute without them). |
| `TRACK_KEY`                               | An agent member's key (made in the workspace's settings, under Agents), for filing issues. Needs all four `TRACK_*` variables.                               |
| `HIDDEN_SERVICES`                         | Optional. More services to check that the page does not show, as JSON text (see [Services the page does not show](#services-the-page-does-not-show)).        |
| `MANUAL_KEY`                              | At least 32 random characters. Turns on `POST /api/manual` for manual incidents and maintenance windows.                                                     |

## Watching your services

`SERVICES` is a list of HTTPS health URLs, in the order the page shows them. Each entry needs a
stable `id` (lower-case letters, digits and dashes, up to 32), a `name` and a `url`. It may set
`expect` (the status that means up, 200 by default), `contains` (text the body must include), or
`team` (a Track team's key). Keep an `id` stable after the first deploy: D1 stores history under
it. A service on a Custom Domain in the same zone as the Worker can be checked; one on a route
can't be fetched from a Worker on that zone.

Watching other services is configuration only, not a code change.

## Services the page does not show

An entry with `"public": false` is checked, opens and closes incidents, and is alerted on and filed
in Track like the others. The page, `/api/status` and every other public answer say nothing of it:
not its name, address, state, incidents or number, and the page's headline does not count it. This
suits an address that is only your own business, such as the health of a product's scheduled jobs.

**Keep such services in the secret `HIDDEN_SERVICES`.** `"public": false` hides a service from
visitors, but an entry in `wrangler.jsonc` can be read by everyone who can read that file. The secret
is JSON text, a list of entries as in `SERVICES`:

```json
[
	{
		"id": "shop-jobs",
		"name": "Shop jobs",
		"url": "https://shop.example.com/health/jobs",
		"contains": "\"ok\":true",
		"everyMinutes": 5,
		"downAfter": 3
	}
]
```

Write it to a file outside the repository and set the secret from that file, so that the value is not
in your shell's history. Each time replaces the whole list:

```sh
bun run wrangler secret put HIDDEN_SERVICES < ../hidden-services.json
# PowerShell:
Get-Content -Raw ../hidden-services.json | bun run wrangler secret put HIDDEN_SERVICES
```

Add `--env <name>` if you deploy a named environment. Cloudflare holds up to 5 KB in one secret, some
twenty such entries.

- Every entry is hidden. `"public": false` may be left out, and `"public": true` is refused.
- An `id` can be used once across both lists.
- Missing or empty, the secret changes nothing.
- If it can't be read at all (not JSON, or not a list), none of its services is checked. If one entry
  is wrong, only that one is not checked; the others are. Either way the public services are
  checked, alerted on and shown as always, and then the scheduled run fails each minute with
  `configError` in Workers Logs, saying how many entries were left out. The message gives the entry's
  place in the list, such as `HIDDEN_SERVICES[2].url isn't a URL.`, and never a name or an address.
  No mail says so unless the error watch covers this Worker, so look at the logs after you set the
  secret. While an entry is wrong, an incident of a service that is no longer set up is left open, as
  that entry may be the service.
- The secret outlives the code. Versions from before this one stop at one wrong entry, and versions
  from before service bindings (#73) can't read an entry with a `binding`. Before you go back to
  such a version, take its binding entries out of the secret, or no hidden service is checked.

An entry with `"public": false` in `SERVICES` works the same way, for a file that only you can read.

| Field          | What                                                    | Without it                                 |
| -------------- | ------------------------------------------------------- | ------------------------------------------ |
| `public`       | `false` keeps the service off the page                  | Public in `SERVICES`, hidden in the secret |
| `everyMinutes` | Minutes between its checks, 1 to 60                     | Every minute                               |
| `downAfter`    | Failed checks in a row before an incident, from 1 to 10 | 2                                          |

With the example, an incident opens about ten minutes after the first failed check, and starts at
that check. `everyMinutes` and `downAfter` are for services that are not public, as the page promises
the same checks for all it shows; on a public one they are refused. Services with the same interval
take turns, so they are not all checked in one minute. A slow spell still takes five slow checks in a
row: 20 minutes from the first at this interval. At least one service must be public.

An outage's alert mail can name what is late. If the failed answer's `content-type` is JSON and its
body has a `jobs` list, the mail quotes the `name` of each job whose `state` is `late` or `failed`,
up to ten, and nothing else of the answer:

```json
{ "ok": false, "jobs": [{ "name": "daily-export", "ageMinutes": 1500, "state": "late" }] }
```

The names are only in the mail; D1, the logs, Track and the page never get them. They come from the
check of the same run, so a mail that is sent again in a minute without a check goes without them.
This works for public services too. A job's name should hold nothing you wouldn't put in a mail.

Know this before you use it:

- `POST /api/manual` refuses an entry for such a service, in the words it has for an unknown one: an
  entry is a notice on the page.
- A service made public later brings its history and incidents with it. Give it a new `id` to start
  without them.
- Mails, Track issues, and the logs and traces in your Cloudflare account do name a hidden service.
- When you take a service off the page, a copy made before can still be served for up to five minutes.
- Mails and issues about it carry no link to the page.

### A service with no public address

A Worker of your own account that has no address on the internet can be checked over a service
binding. Give its entry `binding` and `path` in place of `url`; everything else is as for a url:
what counts as up (`expect`, `contains`), the ten-second limit, the second try, `downAfter`, the
alerts and Track.

```json
[
	{
		"id": "backup-jobs",
		"name": "Backup jobs",
		"binding": "BACKUP_JOBS",
		"path": "/health/jobs",
		"contains": "\"ok\":true",
		"everyMinutes": 5,
		"downAfter": 3
	}
]
```

Then add the binding to your `wrangler.jsonc`, with the name the entry uses. `service` is the name of
the other Worker, and `entrypoint` the class it exports for the binding, if it has one:

```jsonc
"services": [
	{ "binding": "BACKUP_JOBS", "service": "my-backup", "entrypoint": "JobHealth" }
]
```

Wrangler does not pass bindings down to a named environment, so put it in the environment you deploy
(`env.<name>.services`). Gateweave Cloud's own deployment does this in `env.cloud`.

- An entry names a `url` or a `binding`, never both. `path` starts with one `/` (`/` without it), and
  only goes with a `binding`.
- The request goes to the other Worker only, with no address on the internet: its host is a
  placeholder, `service-binding.invalid`, and only the path means anything to it.
- If the Worker has no binding of that name, or the name is of another kind of binding, that service
  is not checked. The others are, and then the scheduled run fails each minute with `configError` in
  Workers Logs, giving the entry's place, such as `HIDDEN_SERVICES[1].binding isn't a service binding
  of this Worker.`, and not the binding's name.
- Mails say where it was checked as the path and the binding's name. Like the address of any hidden
  service, no public answer says anything of it.

**What it costs.** Each check is one request, or two when it fails, as it is tried again. It writes
six D1 rows, and one more when it is deleted after a week. Fifteen services checked every five minutes
make 4,320 checks a day: 4,320 to 8,640 requests, about 30,000 rows written and about 86,000 rows
read. Drawing the page reads none of their rows.

## The error watch

A health check can't see a page or API that broke while the service still answers. With
`ERROR_WATCH` and `ANALYTICS_TOKEN` set, every 15 minutes the Worker asks Cloudflare's analytics
how often your hosts answered 5xx and your Workers failed, and emails when the count and share
reach the thresholds. Each run also rereads the previous window by minute; late analytics are
counted once in the window they belong to:

```jsonc
"ERROR_WATCH": {
	"account": "<your account id>",
	"zone": "<your zone id>",
	"hosts": ["example.com", "api.example.com"],
	"scripts": ["my-site-worker"],
	"minErrors": 10,
	"minShare": 0.05
}
```

`account` and `zone` may be left out of the setting and set as the secrets `ERROR_WATCH_ACCOUNT`
and `ERROR_WATCH_ZONE` instead, so that a file you publish names neither. Gateweave Cloud does this.
Leave `ERROR_WATCH` out to turn the watch off.

A mail of the error watch whose run is cut off is sent once more after ten minutes. If that says
nothing either, Workers Logs gets `errorAlertsUnconfirmed`, and you should check the mailbox.

A mail that can't go is logged as `errorAlertsFailed` with Email Service's code, such as
`E_SENDER_NOT_VERIFIED`, and tried again every 15 minutes for three days. With `ALERT_TO` and the
Track settings set, the first new one of a day also files one issue with the code and the alerts' rows.

If `ERROR_WATCH` is set and the ids are in neither the setting nor the two secrets, the setting is
invalid, and the Worker reads it on every run, before it looks at the quarter hour. So the scheduled
run then fails **every minute**, not every 15 minutes, and the error watch does not run. The service
checks, incidents and alerts of that minute still run, because the two parts run side by side and
one failing does not stop the other.

## Manual incidents and maintenance

With the secret `MANUAL_KEY` set, `POST /api/manual` writes an entry no check can infer. Send it a
JSON object with `Authorization: Bearer <key>`. Times are milliseconds since the Unix epoch. An
incident is open until a second call ends it; a maintenance window needs both times:

```sh
curl -X POST https://status.example.com/api/manual \
  -H "authorization: Bearer $MANUAL_KEY" \
  -H "content-type: application/json" \
  --data '{"kind":"incident","service":"api","text":"Customers cannot sign in."}'

curl -X POST https://status.example.com/api/manual \
  -H "authorization: Bearer $MANUAL_KEY" \
  -H "content-type: application/json" \
  --data '{"kind":"maintenance","service":"api","text":"Database upgrade.","startedAt":1780000000000,"endedAt":1780003600000}'
```

A post whose answer is lost may still have written its entry. When you, or a script, may send the
same post again, give it a `requestId` of your own: 1 to 100 letters, digits, `.`, `:`, `-` or `_`,
new for each event and the same for each try. A repeat with the same content answers with the first
entry and writes nothing; the same `requestId` with other content is refused with HTTP 409. Without
a `requestId`, every post is a new entry.

```sh
curl -X POST https://status.example.com/api/manual \
  -H "authorization: Bearer $MANUAL_KEY" \
  -H "content-type: application/json" \
  --data '{"kind":"incident","service":"api","text":"Customers cannot sign in.","requestId":"signin-2027-01-04"}'
```

The answer carries the entry's `id`. End an open incident with `{"action":"end","id":123}` and the
same headers. A manual incident's end time must be at or before the current time. If the incident
has already ended, the endpoint returns HTTP 409.

The same call works on a maintenance window. One that has not started is removed from the page and
from the history; a running one ends at `endedAt`, or now. Repeating the original post with its
`requestId` after a removal would write the window again.

When you take a service out of the settings, or change its `id`, the next run ends its open outage
or slow incident and files nothing new for it. If its start was mailed, one more mail says it is no
longer checked, and if it has a Track issue, that issue gets a comment saying so. A service last
checked more than a day earlier ends without either.

An alert mail is claimed before it is sent. One that Email Service refuses is tried again on the next
check, and logged as `alertsFailed` with its code. One whose answer is lost is tried once more after ten minutes; if that says nothing either,
Workers Logs gets `alertsUnconfirmed`, and you should check the mailbox.

A manual entry is for a public service only (see
[Services the page does not show](#services-the-page-does-not-show)).

A manual incident makes its service down on the page and sends alert email; a maintenance window
is only shown for its planned time. Neither is filed in Track.

## Incidents in Track

Set `TRACK_URL`, `TRACK_WORKSPACE`, `TRACK_TEAM` and the secret `TRACK_KEY` and each incident is
filed as an issue, with one comment when it ends. Without all four, nothing is filed. The README
describes how.

## Traces

Cloudflare can keep a trace of a request or a scheduled run: how long each D1 statement, check and
email took, as spans beside the logs. The template leaves traces off. Gateweave's own page
(`env.cloud`) keeps them for one request or run in 20:

```jsonc
"observability": {
	"enabled": true,
	"redact_query_string": true,
	"traces": { "enabled": true, "head_sampling_rate": 0.05 }
}
```

What a trace holds, from
[Cloudflare's list of spans and attributes](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/):

- **D1 statements:** each statement's text (`db.query.text`), rows read and written, and timing.
  Every statement here binds its values (`?1`, `?2` …) and builds its text only from the code's own
  words, so the text holds no service's answer, address or incident. `test/sql-text.test.ts` fails
  if a statement interpolates anything else.
- **Checks and other fetches:** the URL fetched, its method, status and timing. These are the
  services' configured addresses, Track's and Cloudflare's API. Headers such as the Track key and
  the analytics token are not recorded, and no body is.
- **Requests to the page:** the path, with the query string removed (`redact_query_string`), and
  what Cloudflare records of the visitor: country and city, network (ASN) and user agent. No route
  takes a secret in its path; `/api/manual` reads its token from the `Authorization` header.

Traces stay in your Cloudflare account and count towards Workers Observability's allowance, shared
with logs ([pricing](https://developers.cloudflare.com/observability/pricing/)). Nothing is exported
to another service unless you add a destination in the dashboard.

**To turn traces off**, set `"traces": { "enabled": false }` (or remove `traces`) in the
environment you deploy, and deploy again (`bun run deploy:cloud` for Gateweave's page). Logs stay
on. Traces already kept expire with Workers Observability's retention. To keep a different share,
change `head_sampling_rate` (from 0 to 1).

## Keeping a copy up to date

The checks send the user agent `StatusMonitor/1`, with ` (+PAGE_URL)` when `PAGE_URL` is set (older
versions sent `GateweaveStatus/1`). If a firewall rule or allowlist of a checked service matches the
user agent, update it when you take this change.

Pull this repository's changes and run `bun run deploy` again; migrations are append-only, so
an update never rewrites yours. A copy that keeps its real values in `wrangler.jsonc` will see
conflicts on that file: keep your values and take the new settings from the template. To keep your
values apart from the template, put them in a named environment of the same file, as Gateweave
Cloud does below, and add scripts like `deploy:cloud` for it.

## Gateweave Cloud's own deployment

status.gateweave.com is the environment `cloud` of `wrangler.jsonc`, in the same file and the same
repository as the template, the way Gateweave's other products keep theirs. Wrangler does not carry
bindings and variables into an environment, so `cloud` repeats the ones the Worker needs: the D1
database `gateweave-status` with its id, the `EMAIL` binding, and every variable, with the page's
name, description, address and home link. Wrangler does inherit some settings, and `cloud` states
two of them on purpose: its `name` (`gateweave-status`, the live Worker's; without it the name
becomes `status-cloud`, a second Worker) and its `routes` (the Custom Domain
`status.gateweave.com`; without it the template's `status.example.com` is inherited). It also
states the cron trigger and `workers_dev`, which would be inherited with the same values, and
`observability`, which differs: Gateweave's page also keeps traces (see "Traces"). A database's id names a resource and grants nothing. The file
names no Cloudflare account and no zone: the account is `CLOUDFLARE_ACCOUNT_ID` in the environment,
and Cloudflare finds the zone from the Custom Domain. The error watch's account and zone ids are
the secrets `ERROR_WATCH_ACCOUNT` and `ERROR_WATCH_ZONE`.

The next deploy of status.gateweave.com, and every one after it, is:

```sh
export CLOUDFLARE_ACCOUNT_ID=<Gateweave's account id>   # PowerShell: $env:CLOUDFLARE_ACCOUNT_ID = "..."
bun run deploy:cloud
```

with Wrangler logged in to that account (or `CLOUDFLARE_API_TOKEN` set). `bun run deploy:cloud` runs
`bun run check:cloud-secrets`, `bun run db:migrate:cloud` (`wrangler d1 migrations apply DB
--remote --env cloud`) and then `wrangler deploy --env cloud`, so the cron never meets an older
schema. It updates the live Worker `gateweave-status` in place. Never run plain `bun run deploy` for it: that deploys the template.

`bun run check:cloud-secrets` runs first and refuses to go on, changing nothing, unless the Worker
has `ERROR_WATCH_ACCOUNT`, `ERROR_WATCH_ZONE` and `ALERT_TO`: without `ALERT_TO` an outage reaches
nobody and no run says so. It reads only the secrets' names (`wrangler secret list --env cloud`),
never a value. It also says, and goes on, when the optional `HIDDEN_SERVICES`, `TRACK_KEY` or
`ANALYTICS_TOKEN` is not set, with what goes missing: hidden services, filing in Track, the error
watch. Without the error watch's two ids the scheduled run would fail every minute, because
`ERROR_WATCH` no longer carries them; the checks and alerts would still run. Set what is missing
once, before the first deploy of this version:

```sh
bun run wrangler secret put ERROR_WATCH_ACCOUNT --env cloud
bun run wrangler secret put ERROR_WATCH_ZONE --env cloud
bun run wrangler secret put ALERT_TO --env cloud
```
