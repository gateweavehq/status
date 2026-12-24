# Running Status with Bun

Use Bun 1.5.0 and Node.js 24. Install once in a clean checkout, then use the same commands as CI.

```sh
bun install --frozen-lockfile
bun run audit:dependencies
bun run verify
```

## Choosing a runtime

- Bun installs the packages in `bun.lock` and runs the scripts in `package.json`.
- Wrangler uses Node.js to generate Worker types, run the development server and deploy. Keep
  Node on PATH. The deployed Worker runs in workerd.
- `bun run typecheck` generates the types and runs `tsc` for the application and tests.
  `bun run typecheck:bun` checks the same two projects with `bun check --no-script`.
  Plain `bun run check` runs Oxlint and Oxfmt.
- `bun run test:node` and `bun run test` both use Vitest and the Cloudflare plugin. The second
  command runs the local Vitest entry point under Bun. Both use workerd, the D1 migrations
  and the stand-in service. Running plain `bun test` on the Worker tests skips the plugin that
  provides `cloudflare:test`.
- The same two commands also run the standalone tests under Node and Bun respectively.
  Put standalone suites in `scripts/` and name them `*.node-test.mjs` so they stay outside
  Vitest's discovery patterns. Both commands use `scripts/run-standalone.mjs`.

## Changing dependencies

Pin direct versions. Keep the 14-day release age in `bunfig.toml` and the install-script
allowlist in `package.json`. Bun applies the age filter when resolving new versions.
A frozen install can reuse younger entries that already exist in the lock. Review newly
locked versions and document any approved exception on the pull request.
The install-policy tests use a loopback registry and local package fixtures. They
check releases on both sides of the cutoff and verify that only the two approved
packages can run their install scripts.

An older updater can drop Linux binary filters and install-script metadata while
leaving the lockfile format number intact. If the lock metadata test fails, start
in a clean checkout of the target branch. Apply only the proposed manifest changes
and run `bun install --lockfile-only --ignore-scripts` with the pinned Bun version.
Compare package versions and integrity hashes with the proposal before verifying
the new lock. Running the command on the damaged lock can leave it unchanged.

The audit reads the unfiltered registry response from `bun audit --json`.
Critical findings always fail. The policy requires exact dependency paths to accept a
high finding. The raw registry report omits those paths, so high findings block a
release until fixed. The checked-in policy has no high exceptions. A failed request
or malformed response also stops CI.

## Reverting the migration

Revert the migration's squash commit, then use a clean checkout and its restored
lockfile, package manager pin and CI commands. Run the audit before considering a
release. Check the restored package manager against current advisories as well.
No D1, binding or deployed Worker change is part of this migration.

See [Bun installation](https://bun.com/docs/pm/cli/install#minimum-release-age),
[install scripts](https://bun.com/docs/pm/lifecycle), [Bun audit](https://bun.com/docs/pm/cli/audit)
and [Cloudflare's Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/).
