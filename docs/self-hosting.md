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
- Node.js 24 and Bun 1.5.0.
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

| Setting            | What                                                                                                  | Without it                            |
| ------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `SERVICES`         | The services to check, below                                                                          | The Worker does not run               |
| `PAGE_NAME`        | The page's name: its title, heading and what alerts and issues sign with                              | "Status"                              |
| `PAGE_DESCRIPTION` | The page's description, for search results and link previews                                          | A neutral sentence                    |
| `PAGE_URL`         | The page's own address. Alerts and issues link to it and the checks' user agent names it              | No link, user agent `StatusMonitor/1` |
| `HOME_URL`         | Where the heading and the footer link, such as your site                                              | No link                               |
| `ALERT_FROM`       | The sender of alert email, such as `Status <status@example.com>`; its address must be in `send_email` | No email                              |
| `ERROR_WATCH`      | The error watch, below                                                                                | Off                                   |
| `TRACK_URL`        | Track's address, such as `https://track.example.com`                                                  | Nothing is filed                      |
| `TRACK_WORKSPACE`  | The Track workspace's slug                                                                            | Nothing is filed                      |
| `TRACK_TEAM`       | The Track team's key for issues, unless a service names a `team`                                      | Nothing is filed                      |
| `TRACK_LABELS`     | Label names for each issue, comma-separated; they must exist                                          | No labels                             |

## Secrets

Set each with `bun run wrangler secret put NAME`. For local runs keep them in `.dev.vars`,
which Git ignores. There is no example file.

| Secret                                    | Purpose                                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ALERT_TO`                                | One address or a comma-separated list for incident and error-watch email. Without it, incidents show only on the page.                                       |
| `ANALYTICS_TOKEN`                         | Reads Cloudflare analytics for `ERROR_WATCH`: Account Analytics Read on its account, Analytics Read on its zone.                                             |
| `ERROR_WATCH_ACCOUNT`, `ERROR_WATCH_ZONE` | The account's and the zone's ids for `ERROR_WATCH`, needed when it leaves `account` and `zone` out (then the scheduled run fails every minute without them). |
| `TRACK_KEY`                               | An agent member's key (made in the workspace's settings, under Agents), for filing issues. Needs all four `TRACK_*` variables.                               |
| `MANUAL_KEY`                              | At least 32 random characters. Turns on `POST /api/manual` for manual incidents and maintenance windows.                                                     |

## Watching your services

`SERVICES` is a list of HTTPS health URLs, in the order the page shows them. Each entry needs a
stable `id` (lower-case letters, digits and dashes, up to 32), a `name` and a `url`. It may set
`expect` (the status that means up, 200 by default), `contains` (text the body must include), or
`team` (a Track team's key). Keep an `id` stable after the first deploy: D1 stores history under
it. A service on a Custom Domain in the same zone as the Worker can be checked; one on a route
can't be fetched from a Worker on that zone.

Watching other services is configuration only, not a code change.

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

An alert mail is claimed before it is sent. One that Email Service refuses is tried again on the next
check. One whose answer is lost is tried once more after ten minutes; if that says nothing either,
Workers Logs gets `alertsUnconfirmed`, and you should check the mailbox.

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
has both secrets. It reads only the secrets' names (`wrangler secret list --env cloud`), never a
value. Without them the scheduled run would fail every minute, because `ERROR_WATCH` no longer
carries the ids; the checks and alerts would still run. Set them once, before the first deploy of
this version:

```sh
bun run wrangler secret put ERROR_WATCH_ACCOUNT --env cloud
bun run wrangler secret put ERROR_WATCH_ZONE --env cloud
```
