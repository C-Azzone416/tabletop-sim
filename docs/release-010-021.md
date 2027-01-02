# Release checklist for migrations 010–021

**Hold the release until Caroline has reviewed the exact candidate and Bagel
has verified a recoverable backup.** Merging to `main` deploys production.
The client and server deploy separately. The server [runs migrations at
boot](../packages/server/src/index.ts) **before** it checks the access settings.
An unsuccessful startup can still leave changed data.

## Before the merge

1. **Caroline** records the live client and server revisions, artifacts, build
   commands and environment configuration references. Confirm the production
   database identity and schema with Bagel. Keep credentials out of tickets
   and logs. The production server configuration lives outside this repo.
   Verify the root build includes every workspace (`npm ci && npm run build:server`),
   the start command runs `packages/server/dist/index.js` and the root `db/`
   directory and migration dependencies are present. See [deployment](deployment.md).
2. **Caroline** confirms `NODE_ENV=production`, the intended `DATABASE_URL`,
   `CORS_ORIGINS`, `API_ACCESS_KEY` and `PROFILE_ALLOWLIST` on the server.
   Check the production client build uses the matching `NEXT_PUBLIC_SERVER_URL`
   and `NEXT_PUBLIC_API_ACCESS_KEY`, plus a configured `AUTH_SECRET`.
   Keep `ENABLE_DEV_SEED` and `NEXT_PUBLIC_ENABLE_DEV_TOOLS` off. The public
   client key alone cannot establish a player's identity. Keep the
   [access controls](access-control.md) in place during rollback too.
3. **Bagel**, when separately authorized, checks the target and search path
   using a read-only connection. Check `SELECT to_regclass('_migrations')`
   first. If the result is null or access fails, stop. The
   [read-only inventory](../db/check-release-010-021.sql) compares exact
   filenames and shows when each was recorded. Expect 001–009 applied.
   Record the status of 010–021. Pause for gaps, unexpected names, partial
   upgrades or a mismatch with the actual schema. A ledger row alone cannot
   verify the DDL. Never remove ledger rows to force a retry.
4. **Bagel** drains writers and WebSocket sessions for the cutover. Prevent
   old and new instances from serving traffic together. Take a full, consistent
   provider snapshot or pin a verified point-in-time recovery position
   immediately before the merge. Record the database identity, timestamp,
   recovery ID, retention and matching client and server artifacts. Preserve
   schema, data, ledger, functions, triggers, constraints, indexes, extensions,
   roles and grants. If using a logical backup, account for cluster roles
   separately ([PostgreSQL backup scope](https://www.postgresql.org/docs/18/app-pgdump.html)).
5. **Bagel** restores into a separate isolated target. Verify the ledger, schema,
   row counts, representative profiles, game and turn references, and room
   creation with the matching old build on the copy. Confirm access controls
   there. Record the restore time and result. If the snapshot already contains
   018, prove a compatible application fallback first. The old server alone
   cannot create rooms at that point. Keep writes paused through verification.
6. **Caroline** confirms the staged client and server match the reviewed
   release, checks the game playthroughs, CI and dependency report, and decides
   the production smoke schedule. Check the actual release diff against
   [#353](https://github.com/C-Azzone416/tabletop-sim/pull/353) before merging.
   Only Caroline merges after Bagel confirms the backup and restore gate.

## Compatibility with the previous server

Baseline [main at 4f9cc6ac](https://github.com/C-Azzone416/tabletop-sim/tree/4f9cc6acb80a5ed2b2c4ed5aed1d71fc8b59b9c0)
uses [this insert](https://github.com/C-Azzone416/tabletop-sim/blob/4f9cc6acb80a5ed2b2c4ed5aed1d71fc8b59b9c0/packages/server/src/db/games.ts#L4-L10).
Each row describes the additional effect of that [migration](../db/migrations).
**From 018 onward the old insert fails**, including after 019, 020 and 021.
There are no supplied down migrations. The last column describes what
reversing the schema would cost. Keep the schema intact during recovery.

| File | Change | Old server compatibility | Reversibility |
|---|---|---|---|
| 010 | Mark info tokens created by dev tools. | Yes. Old inserts default to false. | Removing the flag loses token provenance. |
| 011 | Track each profile's mission results. | Yes. Old play does not record progress. | Removing the table loses progress. |
| 012 | Mark how a room was created. | Yes. Old inserts default to lobby, including old dev seeds. | Removing the column loses room provenance. |
| 013 | Store possible wires per game. | Yes. Old play ignores these rows. | Removing the table loses candidate sets. |
| 014 | Add a checked and indexed game type, defaulting to Wire Game. | Yes for Wire. Old code treats every room as Wire. | Removing the column loses game identity. Preserve typed rooms. |
| 015 | Store Spades state. | Old SQL works. Old code cannot play these rooms. | Removing the table loses state. |
| 016 | Permit Flip and store games and round scores. | Old SQL works. The old build cannot safely load Flip. | Preserve state and scores. A narrower type check rejects existing Flip rooms. |
| 017 | Add optional round score details. | Yes. Old code ignores these details. | Removing the column loses details that totals cannot reconstruct. |
| 018 | Backfill capacity to 5 for Flip and 4 otherwise. Require it on new rooms with no default. | **No.** The old server omits capacity. Its joins also assume four seats. | A default of 4 fixes only the insert. Removing the column loses room limits. |
| 019 | Require supplied join codes of at least four characters. Repair short codes and clear invalid turn holders. Deleting the current player clears the turn. | No additional failure. The old generator supplies six characters. Repaired codes are 32 characters and cannot be typed into the normal join form. | Constraints can be changed. Original codes and cleared references require a backup. |
| 020 | Clear invalid wire targets on turns. Deleting a wire clears either reference. | No additional failure. Old turn readers accept null targets. | Foreign keys can be changed. Cleared references require a backup. |
| 021 | Record which stand each wire sits on. Existing wires go on stand 1. | No additional failure. Old wire inserts default to stand 1. Old play ignores the column. | Removing the column loses the second stand in two- and three-player Wire rooms. |

### Rehearsal evidence

On a throwaway PostgreSQL 18.6 database (PGlite 0.5.16), applying the actual
SQL files in order allowed the old game and player inserts through 017. At
018, 019 and 020 the game insert failed with SQLSTATE `23502` on
`max_players`. The new insert succeeded. In isolated tests, supplying a
temporary capacity default made the old insert pass, and 019 alone after 017
also passed with the old six-character code. A missing or short code failed
after 019. Player deletion cleared the turn and wire deletion cleared both
targets. Restoring a 009 snapshot into a second disposable instance recovered
the original code, turn holder, wire references and ledger. The old room
insert succeeded there. Injected failures at the end of 019 and 020 each
rolled back that file's changes and left its ledger entry absent. A retry
completed the remaining steps. The next run found none pending. The inventory
also flagged an unexpected filename in a read-only transaction. These tests
use synthetic data. Bagel still needs to verify the real backup and the
matching application separately.

To reproduce the compatibility check, use only a disposable in-memory
PostgreSQL instance. Apply the baseline through 009, then apply each file
in order in its own transaction. After each commit, try the previous insert
with a fresh six-character code and mission 1. Compare it with the new insert
that also supplies game type, capacity and origin once 018 has run. To test
019 independently, use a separate copy through 017 and apply just 019 there.
Never skip 018 on a deployment. The previous Wire engine also passed hosting,
four-player setup, a detector turn and the profile rejoin lookup through 017
and on the restored 009 snapshot using the in-memory SQL connection.

A second rehearsal on 2 January 2027 used a throwaway PostgreSQL 18 server and
the real `db/migrate.ts` runner. The copy started at 009 with 500 profiles,
300 rooms, 1,200 players and 7,200 wires, all synthetic. Applying 010–021 took
under a second and kept every row count. The inventory listed all 21 names as
applied, and every existing wire was on stand 1. The old wire insert still
worked, and the old room insert failed on `max_players` as expected. Restoring
the 009 backup into a separate database recovered the same counts and nine
ledger entries, and the old room insert worked there. Production timing will
depend on its size and load.

## Cutover and recovery

- Allow one new server to start under maintenance. Check the revision and
  boot logs, verify all 21 names and confirm the client matches. Have an
  authorized tester verify sign-in, hosting, joining and reconnecting before
  admitting general traffic. Require existing tabs to reload.
- The [runner](../db/migration-runner.ts) commits each migration and its
  ledger row together. A later failure leaves earlier commits applied.
  019 locks players then games and 020 locks turns then wires, both
  exclusively with a 10-second lock timeout per lock attempt. 021 also
  locks wires but sets no timeout, so it waits if anything else is using
  that table. If startup hangs or fails, keep traffic paused. Check the
  failed file and ledger, resolve contention or configuration, then retry
  the reviewed build.
- **Prefer a corrected build on the migrated database.** The old runner
  ignores later ledger entries. Redeploying old code leaves the schema in
  place. Old clients and servers cannot safely resume Flip, newer Wire rules,
  five-player games or the new access controls.
- **If a full rollback is required**, freeze writes, preserve a fresh recovery
  point for the failed deployment and keep the upgraded database intact.
  Restore the verified pre-release backup into a separate target. If writes
  occurred after the backup, Caroline must accept the recovery point and a
  reconciliation plan first. Those later writes will be absent from the
  restore. If no compatible restore point exists, stay in maintenance and
  fix forward.
- Bagel verifies the restored schema, ledger, data and access restrictions.
  Repoint the matching previous server at the verified restore, restore the
  matching client, and check the pair behind the maintenance gate. Keep
  external access closed if the old build lacks required protection. Reopen
  only after owner approval and successful smoke checks.
