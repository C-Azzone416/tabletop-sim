import { randomUUID } from "crypto";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../../db/migration-runner.js";
import { EXPECTED_MIGRATIONS } from "../src/db/migrations.js";

// Runs 019 against a real Postgres, because what matters about it (existing
// rows, constraint enforcement, delete behaviour) cannot be seen in the SQL
// text. Opt-in through its own variable, never DATABASE_URL, so a plain
// `npm test` cannot reach a developer's database. See docs/local-dev.md.

const MIGRATION = "019_harden_join_code_and_turn_fk.sql";
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
const before = EXPECTED_MIGRATIONS.slice(0, EXPECTED_MIGRATIONS.indexOf(MIGRATION));
const through = [...before, MIGRATION];

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;
// Asks pg for the host it would really use: a ?host= parameter overrides the
// one in the URL. Building a Client does not connect.
if (databaseUrl && !["localhost", "127.0.0.1"].includes(new Client({ connectionString: databaseUrl }).host)) {
  throw new Error("MIGRATION_TEST_DATABASE_URL must point at a local, disposable Postgres");
}

it.runIf(process.env.GITHUB_ACTIONS)("CI provides a database, so the tests below are not skipped there", () => {
  expect(databaseUrl).toBeTruthy();
});

describe.skipIf(!databaseUrl)(MIGRATION, () => {
  let client: Client;
  let schema: string;

  const migrate = (files: string[]) =>
    runMigrations({ query: (text, params) => client.query(text, params) }, migrationsDir, files, { log: () => {} });

  async function addGame(joinCode: string): Promise<string> {
    const { rows } = await client.query(
      "INSERT INTO games (join_code, max_players) VALUES ($1, 4) RETURNING id",
      [joinCode],
    );
    return rows[0].id;
  }

  async function addPlayer(gameId: string, seat = 0): Promise<string> {
    const { rows } = await client.query(
      "INSERT INTO players (game_id, name, seat_order) VALUES ($1, 'P', $2) RETURNING id",
      [gameId, seat],
    );
    return rows[0].id;
  }

  const setTurn = (gameId: string, playerId: string) =>
    client.query("UPDATE games SET current_turn_player_id = $2 WHERE id = $1", [gameId, playerId]);

  async function getGame(id: string) {
    const { rows } = await client.query("SELECT * FROM games WHERE id = $1", [id]);
    return rows[0];
  }

  beforeEach(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    schema = `migration_test_${randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await migrate(before);
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  it("requires every new game to supply a join code of at least 4 characters", async () => {
    await migrate(through);

    await expect(client.query("INSERT INTO games (max_players) VALUES (4)")).rejects.toMatchObject({
      code: "23502",
      column: "join_code",
    });
    for (const tooShort of ["", "ABC"]) {
      await expect(addGame(tooShort)).rejects.toMatchObject({
        code: "23514",
        constraint: "games_join_code_length_check",
      });
    }
    await expect(addGame("ABCD")).resolves.toBeTruthy();
  });

  it("replaces existing too-short codes and leaves every other code alone", async () => {
    const short = [await addGame(""), await addGame("A"), await addGame("ABC")];
    const kept = new Map<string, string>();
    for (const code of ["ABCD", "XYZ789", "L".repeat(200)]) kept.set(await addGame(code), code);

    await migrate(through);

    for (const id of short) {
      expect((await getGame(id)).join_code).toBe(id.replaceAll("-", "").toUpperCase());
      // The row must still be playable: a CHECK is re-evaluated on every update.
      await client.query("UPDATE games SET status = 'active' WHERE id = $1", [id]);
    }
    for (const [id, code] of kept) expect((await getGame(id)).join_code).toBe(code);
  });

  it("clears the turn when the player holding it is deleted, which used to fail", async () => {
    const gameId = await addGame("XYZ789");
    await addPlayer(gameId, 0);
    const current = await addPlayer(gameId, 1);
    await setTurn(gameId, current);
    const deleteCurrent = () => client.query("DELETE FROM players WHERE id = $1", [current]);

    await expect(deleteCurrent()).rejects.toMatchObject({ code: "23503" });

    await migrate(through);
    expect((await getGame(gameId)).current_turn_player_id).toBe(current);

    await deleteCurrent();
    expect(await getGame(gameId)).toMatchObject({ id: gameId, current_turn_player_id: null });
  });

  it("clears a dangling turn left in existing data instead of aborting", async () => {
    const gameId = await addGame("XYZ789");
    // NOT VALID recreates a key that let a bad row in earlier.
    await client.query("ALTER TABLE games DROP CONSTRAINT games_current_turn_player_id_fkey");
    await setTurn(gameId, randomUUID());
    await client.query(
      "ALTER TABLE games ADD CONSTRAINT games_current_turn_player_id_fkey FOREIGN KEY (current_turn_player_id) REFERENCES players(id) NOT VALID",
    );

    await migrate(through);

    expect((await getGame(gameId)).current_turn_player_id).toBeNull();
  });

  it("leaves one validated foreign key and one validated length check behind", async () => {
    await migrate(through);

    const { rows } = await client.query(`
      SELECT conname, confdeltype, convalidated
      FROM pg_constraint
      WHERE conrelid = 'games'::regclass
        AND (conname = 'games_join_code_length_check'
          OR (contype = 'f' AND pg_get_constraintdef(oid) LIKE '%(current_turn_player_id)%'))
      ORDER BY conname
    `);
    expect(rows).toEqual([
      { conname: "games_current_turn_player_id_fkey", confdeltype: "n", convalidated: true },
      { conname: "games_join_code_length_check", confdeltype: " ", convalidated: true },
    ]);
  });

  it("is not applied a second time", async () => {
    expect((await migrate(through)).appliedCount).toBe(1);
    expect((await migrate(through)).appliedCount).toBe(0);
  });
});
