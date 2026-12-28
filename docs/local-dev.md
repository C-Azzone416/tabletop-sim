# Local Development Guide

## Prerequisites

- Node.js 20.19+
- PostgreSQL, 16 or newer (CI uses 16), for example `brew install postgresql@18`

## First-time setup

```bash
# 1. Install dependencies
npm install

# 2. Start Postgres and create the local database
brew services run postgresql@18   # `run` does not register it to start at login
createdb tabletop

# 3. Create the env files
cp packages/server/.env.example packages/server/.env.local
cp packages/client/.env.example packages/client/.env.local
```

In `packages/server/.env.local` set:

```
DATABASE_URL=postgresql://localhost/tabletop
PORT=3001
ENABLE_DEV_SEED=true
```

In `packages/client/.env.local` set `AUTH_SECRET` (generate one with `npx auth secret`) and:

```
NEXT_PUBLIC_SERVER_URL=http://localhost:3001
NEXT_PUBLIC_ENABLE_DEV_TOOLS=true
```

Both `.env.local` files are gitignored.

## Signing in locally

Signing in needs an invitation, even locally. In `packages/server/.env.local` set:

```
GAME_SESSION_SECRET=   # paste the output of: openssl rand -hex 32
PLAYER_INVITATIONS=    # paste the value printed by: node scripts/player-invitations.mjs
```

Use made-up names, and keep these values and the passphrases out of the repository. See `docs/access-control.md`. `/dev` seats need neither.

## Pre-launch access gate (#252)

The server rejects requests that don't carry a shared secret, and restricts profile creation to an invite allow-list — see `docs/access-control.md` for the full design. Both are **off by default in local dev**: leave `API_ACCESS_KEY` / `PROFILE_ALLOWLIST` unset in `packages/server/.env.local` and the app behaves exactly as before, no extra setup needed.

To exercise the gate locally (e.g. testing the sign-in flow against it), set matching values on both sides:

```bash
# packages/server/.env.local
API_ACCESS_KEY=dev-local-key
PROFILE_ALLOWLIST=Dev,Alice,Bob,Carol

# packages/client/.env.local
NEXT_PUBLIC_API_ACCESS_KEY=dev-local-key
```

`/dev/*` routes are still separately gated by `ENABLE_DEV_SEED` — the dev-seed profiles (Dev/Alice/Bob/Carol) are created directly against the database and never go through `POST /profiles`, so they're unaffected by `PROFILE_ALLOWLIST` either way. Only sign-in (`POST /profiles`, via `auth.ts`) checks the invitation and the allow-list.

**In production, both are required** — `buildApp()` refuses to start without them when `NODE_ENV=production`.

## Starting the dev environment

```bash
npm run build:server   # builds the workspace packages the dev servers import
npm run dev            # Next.js on port 3000, Fastify on port 3001
```

Run `npm run build:server` again after changing `shared`, `cards` or a game package. The server applies pending migrations when it boots.

## Stopping the dev environment

Press Ctrl-C (if one server stays up, stop that process too), then `brew services stop postgresql@18`.

## Quick game test

Once the dev environment is running, visit:

```
http://localhost:3000/dev
```

This seeds a game and opens the "Dev" seat in it — no sign-in form or lobby needed. It does not sign you in, so these seats cannot create or join other rooms.

## Running tests

```bash
# Unit tests in every workspace
npm test

# Server tests only
npm test -w packages/server

# Client tests only
npm test -w packages/client
```

Some server tests need a real Postgres and are skipped by default. See [Server tests that need Postgres](#server-tests-that-need-postgres).

## Running the E2E suite locally (#261)

```bash
npm run build:server
npm run build -w packages/client   # NEXT_PUBLIC_* flags are baked in here, not read at runtime
npm test -w packages/client -- --run  # unit tests, not E2E — see below for Playwright

cd packages/client
npx playwright install chromium   # first time only
AUTH_TRUST_HOST=true \
DATABASE_URL=postgresql://localhost/tabletop \
ENABLE_DEV_SEED=true \
CI=1 \
npx playwright test
```

`playwright.config.ts` makes up its own invitations and session secret for each run, so none need setting. Traces are off because they would record what was typed.

`playwright.config.ts` always starts its own server + client processes — it never reuses whatever is already listening on 3000/3001 (fixed by #261; that used to be silent, shared-machine-hostile behavior). **This means two agents/sessions can't both run the suite against the default ports at the same time** — the second one will fail loudly with a port-already-in-use error from the process it tries to start, not a confusing empty game lobby.

To run concurrently, give each session its own ports — both the client's and server's actual listening port are derived from these two URLs, not hardcoded.

Set `CORS_ORIGINS` to the client's origin whenever you change the client port (it defaults to `http://localhost:3000` only). Without it the game lobbies come up empty with no on-page error. The client also has the server URL compiled in, so rebuild it first, then run the suite:

```bash
# from packages/client
NEXT_PUBLIC_SERVER_URL=http://localhost:3012 NEXT_PUBLIC_ENABLE_DEV_TOOLS=true npm run build

AUTH_TRUST_HOST=true \
E2E_BASE_URL=http://localhost:3011 \
E2E_API_URL=http://localhost:3012 \
CORS_ORIGINS=http://localhost:3011 \
NEXT_PUBLIC_SERVER_URL=http://localhost:3012 \
DATABASE_URL=postgresql://localhost/tabletop \
ENABLE_DEV_SEED=true \
CI=1 \
npx playwright test
```

Build with `NEXT_PUBLIC_ENABLE_DEV_TOOLS=true`: the specs reach `/game/[joinCode]` through the dev-tools carve-out, and many fail without it. In a git worktree, run `npm ci` inside the worktree first, or `@tabletop/*` imports resolve to the other checkout's copies.

`CI=1` isn't required (CI already sets it) but is worth setting locally too — it also tightens `retries`/`forbidOnly`, closer to what actually runs in the pipeline. `AUTH_TRUST_HOST=true` is needed because `next start` runs in production mode and otherwise rejects sign-in on localhost. `AUTH_SECRET` comes from `packages/client/.env.local`. `NEXT_PUBLIC_*` values are compiled in, so a stale build with the wrong server URL silently talks to the wrong server no matter what env vars you set afterward.

## Adding a new migration

1. Create `db/migrations/0NN_description.sql`. Never edit a migration that has already merged: databases that ran it will not run it again.
2. Add the filename to both lists: `migrations` in `db/migrate.ts`, and `EXPECTED_MIGRATIONS` in `packages/server/src/db/migrations.ts`
3. Apply locally: `npx tsx db/migrate.ts postgresql://localhost/tabletop`. Use the runner rather than `psql -f`: it records what has been applied and runs each file in a transaction, which some migrations need (019 uses `LOCK TABLE`).
4. Commit the files. CI checks that every migration is registered in both lists.

The server also runs pending migrations when it boots, and refuses to start if one fails, so a migration has to cope with whatever rows already exist.

### Server tests that need Postgres

`db-hardening-migration.test.ts` and `leave-after-wire-targeted.test.ts` in `packages/server/test` run against a real database. They are skipped unless `MIGRATION_TEST_DATABASE_URL` is set, and only accept a local host with the port written in the URL, so they can never fall back to the default port. Each test works in its own temporary schema and drops it afterwards. CI always runs these; to run them locally, use a disposable Postgres on a spare port, not your development database:

```bash
export LC_ALL=C
PGTMP=$(mktemp -d)
initdb -D "$PGTMP/data" -U postgres -A trust
pg_ctl -D "$PGTMP/data" -o "-p 55439 -k $PGTMP" -l "$PGTMP/log" -w start

MIGRATION_TEST_DATABASE_URL=postgresql://postgres@localhost:55439/postgres npm test -w packages/server

pg_ctl -D "$PGTMP/data" -w stop
rm -rf "$PGTMP"
```

## Ports

| Service | Port |
|---------|------|
| Next.js client | 3000 |
| Fastify server | 3001 |
| PostgreSQL | 5432 |

## Vercel: Preview Comments disabled (#284)

The **Vercel Toolbar / Comments** setting for this project (Project Settings → General → Vercel Toolbar) has **Preview = Off**, deliberately, as of #284 (2026-08-29). Production is left at its default (Comments never auto-patches there, per #284's own findings — see the issue for the full evidence trail).

Why: Next 16.3.x's immutable static file upload conflicts with Vercel's automatic preview-comment patch step, which runs on every Preview deployment by default. With it on, every Preview deploy for this project failed outright with `Cannot patch preview comments when immutable static file upload is enabled`. There's no committable fix — this isn't controlled by `vercel.json`, an env var, or anything else in-repo; it's a dashboard-only project setting. If you're bootstrapping a **new** Vercel project for this repo (e.g. after a fork), you'll need to flip this off by hand or Preview deployments will fail the same way.
