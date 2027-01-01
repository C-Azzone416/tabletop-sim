# Needs testing: tabletop-lean/server-speed

Builds on `tabletop-lean/simplify`; test that branch first. Measured against starting commit `4dbcb6f`. Lightest first. Nothing here is claimed as met until it has been run on a quiet computer.

Already run: type checks, lint, and the unit specs covering each changed file. Not run locally since the changes: the full suites, builds of the web client, browser tests, mutation runs, official speed and memory numbers.

Database steps need a local, disposable Postgres on a port other than 5432, called `$DB` below.

| # | What | Command | About |
|---|---|---|---|
| 1 | Line count | `node scripts/lean/count-lines.mjs 4dbcb6f; node scripts/lean/count-lines.mjs HEAD` | seconds |
| 2 | Server unit specs, with the database ones | `cd packages/server && MIGRATION_TEST_DATABASE_URL=$DB npx vitest run --maxWorkers=2` | 1 min |
| 3 | Client unit specs, in halves | `cd packages/client && npx vitest run --maxWorkers=2 --shard=1/2` then `--shard=2/2` | 2 min |
| 4 | Flip, Spades and shared specs | `npm test -w packages/shared -w packages/games/flip -w packages/games/spades` | seconds |
| 5 | Server speed, both versions | `npx tsx scripts/lean/bench-server.ts <checkout> $DB 5 30` | 1 min each |
| 6 | Server start time and peak memory, both versions | `npm run build:server`, then `DATABASE_URL=$DB scripts/lean/bench-boot.sh <checkout> 39412 7` | 1 min each |
| 7 | Mutation runs, most important logic first | `node scripts/lean/mutate.mjs run <target> 1/4` (then 2/4, 3/4, 4/4) for `engine`, `flipGame`, `flipActions`, `handler`, `broadcaster`, `dealer`, `flipScoring` | long |
| 8 | Full build | `npm run build` | minutes |
| 9 | Browser tests | `npm run test:e2e -w packages/client` with the local stack from docs/local-dev.md | minutes |

## Worth a look by hand

- A Flip table with 3 and 5 players: hands, badges, scoreboard, target picker, timeout message.
- A Wire Game board: select a wire on your own rack and on someone else's, open and dismiss each popup, finish and lose a mission.
- Leaving an active Wire Game and an active Flip game, as host and as guest.
- The home page backdrop in light and dark mode.
- The developer page and panel: seed each game, every Flip scenario, reveal and hide tokens, skip turn.

## Known small differences

- The developer panel's buttons now use the same server address as the rest of the client. This only differs when `NEXT_PUBLIC_SERVER_URL` is set to an empty string.
- The developer seed replies list the same values in a different order, and seeded info tokens are saved in a different order. Players cannot see either.
- A developer route sent a join code as a number now replies with it as text.
- Dealing wires with a captain who is not in the game still fails, now with a clear message. Nothing in the game can reach this.
