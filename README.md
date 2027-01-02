# Tabletop Simulator

A browser-based multiplayer tabletop game platform. The playable games are a
co-operative wire-cutting game and Flip, a press-your-luck card game.
Both support three to five players. The host can resize the room in the lobby.
Flip can start once at least three players are seated and everyone is ready.
If a player leaves Flip and ends a round, the remaining players keep their
round scores and breakdowns as long as the room stays open. Flip warns you
if leaving would close the room for everyone.

Both games process moves in order within each room. Flip saves each round's
scores with the move that ended it. If saving fails, the move can be retried.
The current Flip client and automatic timer send the decision they saw, so
a delayed click or timeout can't play a later turn. Older clients without
a decision ID only get duplicate protection while their move is pending.
If a room update fails after a move saves, the server retries the update
without repeating the move. A broken connection still needs to reconnect.

## Layout

| Path | What it is |
|---|---|
| `packages/client` | Next.js web client (Vercel) |
| `packages/server` | Fastify + WebSocket game server (Render); dev-only routes in `src/dev` |
| `packages/shared` | Types, constants and message protocol used by both |
| `packages/cards` | Standard 52-card deck helpers |
| `packages/games/flip`, `packages/games/spades` | Game rules as workspace packages. Spades is not playable yet |
| `db` | SQL migrations and the migration runner |
| `scripts` | CI and post-deploy checks |

## Quick start

Needs Node.js 20.19+ and a local PostgreSQL.

```bash
npm install
createdb tabletop
cp packages/server/.env.example packages/server/.env.local
cp packages/client/.env.example packages/client/.env.local
# edit both .env.local files, see docs/local-dev.md
npm run build:server   # builds the workspace packages the dev servers import
npm run dev            # client on :3000, server on :3001
```

The server applies pending migrations when it boots.

## Checks

```bash
npm test        # unit tests in every workspace
npm run lint
```

Gitleaks checks pull requests to both `develop` and `main` for exposed secrets.
The production smoke check runs on pushes to `main`, manual dispatch, and the
`prod-deployed` event. It has no schedule.

Server tests that need a real Postgres (`MIGRATION_TEST_DATABASE_URL` must name its port), and
the Playwright end-to-end suite, are described in [docs/local-dev.md](docs/local-dev.md).

## Docs

- [Local development](docs/local-dev.md)
- [Deployment](docs/deployment.md)
- [Release and rollback checklist for migrations 010–021](docs/release-010-021.md)
- [Access control](docs/access-control.md)
- [Design system](DESIGN.md) and its [appendix](DESIGN-APPENDIX.md)
- [Wire game rules](docs/games/busters.md)

## Logs

Game logs (wire cuts, info tokens, questions, connections) come from
`packages/server`, on the server host, **not** Vercel, which only hosts the
client. The server logs at `info` by default. Per-action outcomes log at
`debug`: set `LOG_LEVEL=debug` on the server host and restart.
