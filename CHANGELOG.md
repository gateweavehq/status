# Changelog

Notable changes to Gateweave Status, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- When a new alert of the error watch can't be mailed, one Track issue for that day says so, with Email
  Service's code and the alerts' rows. It needs `ALERT_TO` and the Track settings. The logs name the
  code and the rows of every mail that failed.
- A shared link to the page shows its name and description (`og:` and `twitter:` tags, text only).

### Fixed

- An outage that began more than 30 days ago and ended within them is listed, with its whole length.
- A service taken out of the settings, or given a new `id`, no longer leaves its outage or slow
  incident open. The next run ends it with no mail and files nothing.
- A maintenance window can be taken back before it starts, or ended while it runs, with
  `{"action":"end"}`.

## [0.2.1] - 2026-12-31

### Fixed

- **A manual incident no longer shortens an outage.** If checks still show a service as down, the
  service card and `/api/status` keep the earlier start of the outage. The incident keeps its own
  start in the timeline. (#67)

### Security

- `ws`, which the development tools use, is at 8.23.4 and closes a high advisory. (#68)

### If you run your own

- There is no migration, and no new setting, secret or binding, so you can go back to 0.2.0 without
  losing anything.
- Building needs Node.js 22.19 or newer; before, 22.13 was enough. We build and test with Node.js 26.

## [0.2.0] - 2026-12-24

### Upgrading from 0.1.0

- **Bun replaces pnpm**, at 1.5.0, next to Node.js 24: `bun install --frozen-lockfile`, then
  `bun run deploy` (or `bun run deploy:cloud`). A copy that deploys with `pnpm run deploy` has to
  switch; `pnpm-lock.yaml` is gone. Wrangler and the type check still run on Node.
- **Two D1 migrations**, `0006_error_watch_bucket` and `0007_error_alert_delivery`, for the error
  watch. `bun run deploy` applies them before the new Worker goes live, as before. Error alerts that
  were already unsent stay unsent; only new findings are queued.
- **No new required setting or secret.** Traces are on only in `env.cloud`; the template leaves
  them off.

### Added

- **Traces on Gateweave's own page.** `env.cloud` keeps a trace of one request or run in 20 in
  Cloudflare, with query strings removed. The template leaves traces off. docs/self-hosting.md,
  "Traces", says what a trace holds and how to turn traces off. A test checks that no D1 statement
  writes a value into its text, which traces keep.
- **Pause automatic refresh.** A visitor can pause the page's reload every minute.
- **A Permissions-Policy header** on the page denies camera, microphone, geolocation, payment and
  usb, which it never uses, so a script that got in cannot ask for them (#55).

### Changed

- **The page shows up to 20 incidents**, for configured services, from the last 30 days or still
  open, and says when more qualify. `/api/status` adds `incidentTotal`, the number before that cap.
- **The page and `/api/status` are cached for a minute** and written again after each run of the
  checks, so traffic during an incident reads D1 far less. Manual entries show at once. When D1
  fails, a snapshot up to five minutes old is served.
- **Dependencies:** Bun resolves a new version only once it is 14 days old (`bunfig.toml`); a
  frozen install takes `bun.lock` as it is.
- **The error watch's alert names the kind of failure**: the connection dropped, the Worker ran out
  of subrequests, or the read timed out. An analytics answer that can't be read is told apart from
  an API that can't be reached.

### Fixed

- A check of exactly 3 seconds no longer counts as slow: slow means more than 3 seconds, as the
  page, the README and the alerts say (#47).
- With `SERVICES` set wrong, `/` and `/api/status` answer a plain-text 500 and log why, instead of
  Cloudflare's exception page or the old page with a 200 for up to five minutes (#46).
- The error watch tries a dropped, failed or throttled analytics read twice more within its run
  before it alerts; a 429 waits a second first (#38, #39). A wrong token or a bad query still
  alerts at once.
- The error watch counts analytics rows that arrive late only once, counts only visitors' HTTP
  responses, keeps a service's complete results when a read reaches its row limit, and queues
  each alert before sending it, so a send that fails is tried again and never twice.
- With more than one service down or slow, the headline reads as an English list: "Track and Mail
  are down" (#50).
- The "Slow" label and an open maintenance window's name are readable on the light page (#49).
- The `ws` advisory chain in the development tools is patched.

### Gateweave Cloud

- status.gateweave.com also checks Docs and PulseGate (#57).

## [0.1.0] - 2026-11-28

The first public release.

### Changed

- The checks' user agent is now `StatusMonitor/1`, with ` (+PAGE_URL)` when `PAGE_URL` is set; it
  was `GateweaveStatus/1`. A WAF rule or allowlist that matches the old agent needs the new one.

### Added

- **A named environment for Gateweave Cloud.** `wrangler.jsonc` keeps the self-hoster's template at
  the top level and Gateweave Cloud's own deployment as the environment `cloud`
  (`bun run deploy:cloud`). No account or zone id is in the file: the account is
  `CLOUDFLARE_ACCOUNT_ID`, and the error watch may take its `account` and `zone` from the secrets
  `ERROR_WATCH_ACCOUNT` and `ERROR_WATCH_ZONE`.
  `bun run deploy:cloud` first runs a preflight that refuses to deploy unless the Worker has
  both secrets (it reads the secrets' names only). Without them, an `ERROR_WATCH` that names no
  ids makes every scheduled run fail, every minute; checks and alerts still run.

- **Status page and API.** One Worker checks configured services every minute, keeps daily counts
  and incidents in D1, shows 90 days of history, and serves `/api/status`.
- **Incident alerts.** An outage starts after two failed checks. A slow spell starts after five
  late answers. Email alerts report incidents and recoveries, with retries for failed sends.
- **Error watch.** Cloudflare analytics checks watched hosts, Workers and Durable Objects every
  15 minutes for error spikes.
- **Track issues.** Incidents are filed in the configured workspace and the service's team, with
  an end comment when they recover.
- **Manual entries.** The signed `/api/manual` endpoint records manual incidents and maintenance
  windows; manual incidents alert as incidents do, and the page and API show both.
