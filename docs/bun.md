# Running Status checks with Bun

Install Node.js 24, pnpm 12 and Bun 1.5.0. Use the same checkout and dependencies for both runs.

```sh
pnpm install --frozen-lockfile
pnpm run audit:dependencies
pnpm verify
pnpm run verify:bun
```

The Bun path runs Biome, generates local Worker types, checks the source and test TypeScript
projects, then runs the Worker and audit tests. CI reuses the first two steps from the Node path.
Keep pnpm as the installer. Both runtimes must see the same dependency tree.

## Choosing the test command

- For Worker tests use `bun ./node_modules/vitest/vitest.mjs run`. The local Vitest entry point
  runs under Bun. The Cloudflare plugin resolves the virtual `cloudflare:test` module, starts
  workerd, sets up D1 migrations and connects the stand-in service. Running these files directly
  with `bun test` skips that setup. Do not install a substitute package or mock the module.
- For the standalone audit tests use `bun test ./scripts/check-dependency-audit.node-test.mjs`.
  Add new standalone suites to both test scripts. Leave Worker file discovery to Vitest.
- Use `bun check --no-script` for type checking. Plain `bun check` selects the project's
  `check` script, which runs Biome. Keep the TypeScript checks on the Node path as a control.

## When changing the toolchain

Compare the same revision, lockfile, generated types and test names. Check for skipped tests
and missing files even when both commands exit successfully. Record the OS, versions, elapsed
times and any difference in diagnostics. Test a known failure in an isolated copy. A faster
run that misses a failure is a regression. Repeat on the target CI runner before extending
the change to another project.

On a mismatch, reproduce with `pnpm verify` and isolate the failing suite. Keep the failure
visible. To roll back, revert the Bun integration commit. No Worker or database change is needed.

## First local comparison

On Windows, at source revision `8a39573`, Node 24.24.0 and Bun 1.5.0 ran the same 112 Worker
tests across three files and the same 22 standalone tests. The Vitest JSON reports matched
by file, full test name and outcome with no skips. Both used pnpm 12.4.2, Vitest 5.1.2 and
`@cloudflare/vitest-plugin` 1.10.3. As a negative control, running the Status Worker test
directly with Bun's test runner failed to resolve `cloudflare:test`.

Seven warm runs of the standalone suite had median wall times of 155 ms on Node and 50 ms
on Bun, including process startup. This measurement excludes installation, linting and the
Worker suite. Running both paths in CI adds work. Measure the complete job before making
any decision about removing an existing check.

See the [Cloudflare test runtime](https://developers.cloudflare.com/workers/testing/vitest-integration/)
and [Bun 1.5 release notes](https://bun.com/blog/bun-v1.5).
