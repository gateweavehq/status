## What and why

<!-- What does this change, and why is it needed? Link the issue it closes: "Closes #123". -->

## How it was tested

<!-- Commands you ran and what you checked by hand. -->

- [ ] `bun run audit:dependencies` and `bun run verify` pass
- [ ] New lockfile entries meet the release age policy or have a recorded exception
- [ ] Tests cover changed behavior, where needed

## Deploy notes

<!-- Delete what does not apply. Apply migrations before deploying the Worker. -->

- [ ] Adds a D1 migration (never edits one already merged)
- [ ] Changes a variable, secret, binding or checked service in `wrangler.jsonc`
