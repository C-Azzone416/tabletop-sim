# Deployment

The two halves deploy separately. A green PR shows the code is correct; it does
not show that the change reached a running environment.

## Client (Vercel)

`.github/workflows/deploy-vercel.yml` builds and deploys with the Vercel CLI,
using `vercel.json` (builds `shared`, then `client`).

- Push to `main`: production.
- Push to `develop`, and non-draft pull requests: preview. A PR preview is built
  from the branch head, not from the merge with its base. Marking a draft ready
  does not trigger a preview; the next push does.
- Changes that only touch Markdown or `docs/` are not deployed.

## Server (Render)

`render.yaml` describes the `tabletop-sim-dev` service, which follows `develop`.
It runs `npm ci && npm run build:server`, then `npm run start -w packages/server`.
A Blueprint only takes effect if the Render service is connected to it, so check
the dashboard if the two seem to disagree. The production server's settings live
in the Render dashboard and are not described in this repo.

Player sign-in needs `GAME_SESSION_SECRET` and `PLAYER_INVITATIONS` set on the
server (see [access-control.md](access-control.md#player-sign-in)). Set them
before a build that uses them deploys, or nobody can sign in. The client and
server must be deployed together, and existing web sessions have to sign in
again.

Migrations run when the server boots, and a failed migration stops the boot.
Only `dist/index.js` runs them, so never start from `dist/app.js`, and keep the
repo-root `db/` directory in the deployed tree.

After a push to `develop`, the Staging Smoke Check workflow loads the client
deployment (`/`, `/dev`, and their scripts and stylesheets), probes the server's dev routes, and waits for the
server to report that commit at `/version`. The client has no stable staging
URL, so the workflow reads it from the Deploy to Vercel run's log. It does not
run any JavaScript, so it does not show that the app works in a browser.

## Checklists

**Adding a workspace package**

- [ ] Add it to `build:server` in dependency order if the server depends on it,
      and to `build` otherwise
- [ ] CI builds the server side through `build:server`; a client-only package
      also needs a build step in `.github/workflows/ci.yml`
- [ ] Add it to `vercel.json` if the client depends on it
- [ ] Run `npm run check:build-order`
- [ ] Confirm the deploy itself succeeded, not just the PR checks

**Adding a migration** (see also [local-dev.md](local-dev.md#adding-a-new-migration))

- [ ] Register it in `db/migrate.ts` and `packages/server/src/db/migrations.ts`
- [ ] Confirm the server booted after the deploy

**Adding an environment variable**

- [ ] Document it in the package's `.env.example` (`npm run check:env-parity`)
- [ ] Set it on Vercel and Render separately
- [ ] `NEXT_PUBLIC_*` values are compiled into the client at build time, and
      Vercel keeps a separate value per environment
