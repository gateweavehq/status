<p align="center">
  <img src=".github/logo.svg" width="96" height="96" alt="">
</p>

<h1 align="center">Gateweave Status</h1>

A status page for the services your team runs, on your own Cloudflare account. One Worker checks
each service you list every minute, keeps the results in D1, opens and closes incidents, emails
an alert when a service goes down or turns slow and when it recovers, can file each incident as
an issue in Track, and serves a public page with the last 90 days. There is no server and no
database to look after. Add your services to `wrangler.jsonc` and deploy.

See it live: [status.gateweave.com](https://status.gateweave.com), Gateweave Cloud's own page,
which runs this code.

![Gateweave Status showing eight services and their check history](docs/status-page.png)

- **A check** fetches a service's URL and expects a status (200 by default) within 10 seconds, and,
  where set, a piece of text in the body. A redirect counts as an answer, not something to follow.
  A failed check is tried once more after two seconds, so one dropped request is not an outage.
- **An incident** starts with the first failed check of two in a row and ends once two checks in a
  row pass, at the time of the first of them.
- **A slow spell** is an incident of its own kind: a service that still answers, but took more
  than 3 seconds for five checks in a row. Three answers in time end it, and so does an outage,
  which then does the telling. On 2026-11-12 one of Gateweave's services took 3 to 6 seconds a page for ten minutes
  while every check passed; this is for that.
- **A service can stay off the page.** With `"public": false` it is checked, alerted on and filed
  like the others, but nothing a visitor can read says that it exists. The secret
  `HIDDEN_SERVICES` holds such services without naming them in `wrangler.jsonc`. Each may have its own interval
  and its own number of failures before an incident, which suits
  [the health of scheduled jobs](docs/self-hosting.md#services-the-page-does-not-show). A Worker
  of the same account with no public address is checked over a
  [service binding](docs/self-hosting.md#a-service-with-no-public-address).
- **Alerts** go by email through Email Service's binding to `ALERT_TO`. One that couldn't go is
  tried again each minute for three days, and an outage that ended before its alert went is told
  once. Several that ended that way, as after a time without `ALERT_TO`, are told in one mail.
- **The error watch** catches what a health check can't: a page or API that broke while the
  service still answers. Every 15 minutes it asks Cloudflare's GraphQL analytics how often each
  watched host answered 5xx, each watched Worker had execution errors or response stream
  disconnects, and its Durable Objects had execution errors, over the 15 minutes that ended two
  minutes before. The next run reads the previous window again by minute, so analytics that arrive
  late still count, and count only in their own window. An object's stream disconnects aren't
  counted: its caller is one of our Workers,
  and the Agents SDK's MCP servers make one for every request they answer. It emails
  when the count and share reach `minErrors` and `minShare`. Execution errors, stream disconnects,
  and a spike that crosses the threshold only in combination each have their own six-hour quiet
  time. It needs `ERROR_WATCH` and the secret `ANALYTICS_TOKEN`: a token with Account Analytics Read on the
  account and Analytics Read on the zone. If the analytics can't be read, that is emailed too.
  When such an email can't go and Track is set up, one issue a day says so.
- **Track issues** are the record of an incident. When one opens, the Worker files an issue in
  your Track workspace, and when it ends it adds one comment with the end time and the
  length. It never changes the issue's status: a person closes it with the cause. An outage is
  filed at once, a slow spell once it has lasted 15 minutes (priority `high` and `medium`). The
  incident keeps the issue's key, so it is filed once; the description carries
  `status-incident:<id>`, and a retry that may follow a lost answer looks for the issue by its title
  before making another. Filing comes after the alert and never holds it back or fails the run: a
  filing or comment that fails is tried again with a growing wait (a minute, up to half an hour),
  for three days, then given up, logged once, and told once by alert mail when that is set up. When Track answers that it has no issue under the
  kept key (it was deleted or moved there), the key is forgotten, that is logged, and the ended
  incident is not filed again. It needs the settings below. When you turn them
  on, incidents from the last three days are filed too, ended ones included. Older ones are not.
- **Manual entries** are posted to the signed `/api/manual` endpoint with the `MANUAL_KEY` secret:
  a manual incident makes its service down until it is ended, and a maintenance window is shown for
  its planned time without changing the health. A window can be taken back before it starts, or
  ended early. Manual incidents alert as incidents do; maintenance
  windows do not, and neither is filed in Track.
- **The page** shows each service's state, the last 90 days, and up to 20 incidents for configured
  services that were open at some time in the last 30 days. It notes when more qualify. It loads nothing else
  and reloads every minute unless you pause auto-refresh; a cookie keeps the pause until you resume.
  Days with a failed check are also listed in words under a service's bars. `/api/status` has the same data as JSON,
  with `incidentTotal` giving the number that qualify before the display cap.
- **What it keeps:** each check for a week, each day's counts and the incidents for good. No
  answer's body is kept or shown, only its status and how long it took. An outage's alert mail may
  name the late jobs a JSON answer lists.

It runs on Cloudflare, like what it checks, so it can't report an outage of Cloudflare itself. It
reports the failures of one product: a bad deploy, a broken database, an expired certificate.
For the rest, point a monitor outside Cloudflare at `/api/fresh`: it answers 200 while the checks
run and 503 once none has run for five minutes, to `GET` and `HEAD` alike, so the monitor learns
both that the page is down and that the checks behind it stopped. Its text also counts the alert
mails and Track filings given up after three days of tries in the last 30 days, where those are set
up, without naming a service.

## Running it

Requirements: Node.js 26 and Bun 1.5.0.

| Command                         | Purpose                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `bun install --frozen-lockfile` | Install the exact versions in `bun.lock`                                                         |
| `bun run audit:dependencies`    | Check advisories against the dependency policy                                                   |
| `bun run verify`                | Lint, check types and test with [Node and Bun](docs/bun.md)                                      |
| `bun run dev`                   | Run locally. Checks run only when asked: start with `--test-scheduled`, then open `/__scheduled` |
| `bun run deploy`                | Apply migrations and deploy your own copy                                                        |
| `bun run deploy:cloud`          | Apply migrations and deploy Gateweave Cloud's `cloud` environment                                |

Before the first `bun run dev`, and after a new migration, create the local database's tables:

```sh
bun run wrangler d1 migrations apply DB --local --env=
```

See [architecture](docs/architecture.md) for how checks and incidents work, and
[self-hosting](docs/self-hosting.md) for running your own copy.

To deploy your own, follow [self-hosting](docs/self-hosting.md): create the database, replace
the placeholders in `wrangler.jsonc` with your services, route and sender, then `bun run deploy`,
which applies the migrations and deploys. The top level of `wrangler.jsonc` is that template. Gateweave
Cloud's own page (status.gateweave.com) is the environment `cloud` of the same file, deployed with
`bun run deploy:cloud`; the account comes from `CLOUDFLARE_ACCOUNT_ID`, and the file names no account
or zone.

Filing incidents in Track is off until these are set, and nothing else changes without them:

| Setting           | Kind   | What                                                                       |
| ----------------- | ------ | -------------------------------------------------------------------------- |
| `TRACK_URL`       | var    | Track's address, such as `https://track.example.com`                       |
| `TRACK_WORKSPACE` | var    | The workspace's slug                                                       |
| `TRACK_TEAM`      | var    | The team the issues go to, such as `WEB`, unless a service names a `team`  |
| `TRACK_LABELS`    | var    | Label names, comma-separated, such as `Operations`; they must exist        |
| `TRACK_KEY`       | secret | An agent member's key (`gwt_` and 43 characters), made in Track's settings |

Make the agent member in the workspace's settings, under Agents, and put its key in:

```sh
bun run wrangler secret put TRACK_KEY
```

The agent is a member of the workspace like any other, so it needs no more than that. Set the
variables in `wrangler.jsonc`. If only some of the four required settings are there, or one is
wrong, nothing is filed and each run logs `misconfigured`. A label that doesn't exist makes Track
refuse the issue, which is retried until it is given up. The Worker talks to Track's `/mcp` with
plain JSON-RPC (`tools/call` for `create_issue`, `search_issues` and `add_comment`) and never logs
the key or what Track answered.

The sender's domain must be set up for Email Sending. A service on a Custom Domain in the same
zone can be checked; one on a route can't be fetched from a Worker on that zone.

## License

[AGPL-3.0](LICENSE).
