import { randomUUID } from "crypto";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../../db/migration-runner.js";
import { EXPECTED_MIGRATIONS } from "../src/db/migrations.js";

// #520 — leaving a Wire Game failed on a foreign key once the leaver's wires
// appeared in the turn log. Only a real Postgres enforces that, so these run
// the real engine and db modules against one. Opt-in through its own
// variable, never DATABASE_URL, so a plain `npm test` cannot reach a
// developer's database. See docs/local-dev.md.

const MIGRATION = "020_turn_wire_refs_set_null.sql";
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;
// Asks pg for the host it would really use: a ?host= parameter overrides the
// one in the URL. Building a Client does not connect.
if (databaseUrl && !["localhost", "127.0.0.1"].includes(new Client({ connectionString: databaseUrl }).host)) {
  throw new Error("MIGRATION_TEST_DATABASE_URL must point at a local, disposable Postgres");
}

it.runIf(process.env.GITHUB_ACTIONS)("CI provides a database, so the tests below are not skipped there", () => {
  expect(databaseUrl).toBeTruthy();
});

describe.skipIf(!databaseUrl)("turns that point at a deleted wire", () => {
  let client: Client;
  let schema: string;

  const migrate = (files: string[]) =>
    runMigrations({ query: (text, params) => client.query(text, params) }, migrationsDir, files, { log: () => {} });

  beforeEach(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    schema = `leave_test_${randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  describe("leaveGame", () => {
    // An active 3-player Wire Game with the host to act, played through the
    // real engine. db/client.ts connects to whatever DATABASE_URL held when
    // it was first imported, so it is imported fresh for this test's schema.
    async function startWireGame() {
      await migrate(EXPECTED_MIGRATIONS);
      const url = new URL(databaseUrl!);
      url.searchParams.set("options", `-c search_path=${schema}`);
      vi.stubEnv("DATABASE_URL", url.toString());
      vi.resetModules();
      const engine = await import("../src/engine/game-engine.js");
      const gamesDb = await import("../src/db/games.js");
      const wiresDb = await import("../src/db/wires.js");

      const { game, player: host } = await engine.createGame("Host", "wire-game", 4);
      const { player: a } = await engine.joinGame(game.joinCode, "A");
      const { player: b } = await engine.joinGame(game.joinCode, "B");
      for (const p of [host, a, b]) await engine.executePlayerReady(game.id, p.id);
      await engine.startGame(game.id, host.id, 1);
      await gamesDb.updateGameStatus(game.id, "active");

      const hiddenWires = async (playerId: string) =>
        (await wiresDb.getWiresByPlayerId(playerId)).filter((w) => w.status === "hidden");
      // A wrong guess: logs a turn against the target's wire and moves play on.
      const guessWrong = async (from: string, target: string) => {
        const [own] = await hiddenWires(from);
        const [wire] = await hiddenWires(target);
        await engine.executeProposeDualCut(game.id, from, wire.id, own.value!);
        await engine.executeRespondDualCut(game.id, target, false);
      };
      return { engine, gamesDb, game, host, a, b, hiddenWires, guessWrong };
    }

    it("lets a guest leave after another player guessed at one of their wires", async () => {
      const { engine, gamesDb, game, host, a, b, guessWrong } = await startWireGame();
      await guessWrong(host.id, b.id);

      const result = await engine.leaveGame(game.id, b.id);

      expect(result).toMatchObject({ outcome: "left", gameEnded: true });
      expect(result.outcome === "left" && result.players.map((p) => p.id)).toEqual([host.id, a.id]);
      expect(await gamesDb.getGameById(game.id)).toMatchObject({ status: "waiting", currentTurnPlayerId: null });
    });

    // Needs 019 as well: the guess also passed the turn to the player leaving.
    it("lets a guest leave right after a guess at their wire made it their turn", async () => {
      const { engine, gamesDb, game, host, a, guessWrong } = await startWireGame();
      await guessWrong(host.id, a.id);
      expect((await gamesDb.getGameById(game.id))?.currentTurnPlayerId).toBe(a.id);

      expect(await engine.leaveGame(game.id, a.id)).toMatchObject({ outcome: "left", gameEnded: true });
      expect(await gamesDb.getGameById(game.id)).toMatchObject({ status: "waiting", currentTurnPlayerId: null });
    });

    it("lets a guest leave after using the double detector on their own wires", async () => {
      const { engine, game, host, a, b, hiddenWires, guessWrong } = await startWireGame();
      await guessWrong(host.id, b.id);
      const [first, second] = await hiddenWires(a.id);
      await engine.executeDoubleDetector(game.id, a.id, first.id, second.id);

      expect(await engine.leaveGame(game.id, a.id)).toMatchObject({ outcome: "left", gameEnded: true });
    });

    it("still closes the room when the host leaves", async () => {
      const { engine, gamesDb, game, host, b, guessWrong } = await startWireGame();
      await guessWrong(host.id, b.id);

      expect(await engine.leaveGame(game.id, host.id)).toMatchObject({ outcome: "room_closed" });
      expect(await gamesDb.getGameById(game.id)).toBeNull();
    });
  });

  describe(MIGRATION, () => {
    const before = EXPECTED_MIGRATIONS.slice(0, EXPECTED_MIGRATIONS.indexOf(MIGRATION));
    const through = [...before, MIGRATION];

    async function insert(table: string, row: Record<string, unknown>): Promise<string> {
      const columns = Object.keys(row);
      const { rows } = await client.query(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
        Object.values(row),
      );
      return rows[0].id;
    }

    // Two players, one wire held by the second, on the schema before 020.
    async function seed() {
      await migrate(before);
      const game_id = await insert("games", { join_code: "XYZ789", max_players: 4 });
      const actor = await insert("players", { game_id, name: "Actor", seat_order: 0 });
      const target = await insert("players", { game_id, name: "Target", seat_order: 1 });
      const wire = await insert("wires", { game_id, player_id: target, value: "1", color: "blue", rack_position: 0 });
      const addTurn = (wires: Record<string, string>) =>
        insert("turns", { game_id, player_id: actor, action_type: "dual_cut", ...wires });
      return { target, wire, addTurn };
    }

    async function getTurn(id: string) {
      const { rows } = await client.query("SELECT target_wire_id, target_wire_id_2 FROM turns WHERE id = $1", [id]);
      return rows[0];
    }

    it.each(["target_wire_id", "target_wire_id_2"])(
      "keeps the turn and clears %s when that wire's owner is deleted, which used to fail",
      async (column) => {
        const { target, wire, addTurn } = await seed();
        const turn = await addTurn({ [column]: wire });
        const deleteTarget = () => client.query("DELETE FROM players WHERE id = $1", [target]);
        await expect(deleteTarget()).rejects.toMatchObject({ code: "23503", constraint: `turns_${column}_fkey` });

        await migrate(through);
        expect((await getTurn(turn))[column]).toBe(wire);

        await deleteTarget();
        expect(await getTurn(turn)).toEqual({ target_wire_id: null, target_wire_id_2: null });
      },
    );

    it("clears only the dangling half of a turn left in existing data, instead of aborting", async () => {
      const { wire, addTurn } = await seed();
      const columns = ["target_wire_id", "target_wire_id_2"];
      for (const c of columns) await client.query(`ALTER TABLE turns DROP CONSTRAINT turns_${c}_fkey`);
      const first = await addTurn({ target_wire_id: randomUUID(), target_wire_id_2: wire });
      const second = await addTurn({ target_wire_id: wire, target_wire_id_2: randomUUID() });
      // NOT VALID recreates keys that let the bad rows in earlier.
      for (const c of columns) {
        await client.query(
          `ALTER TABLE turns ADD CONSTRAINT turns_${c}_fkey FOREIGN KEY (${c}) REFERENCES wires(id) NOT VALID`,
        );
      }

      await migrate(through);

      expect(await getTurn(first)).toEqual({ target_wire_id: null, target_wire_id_2: wire });
      expect(await getTurn(second)).toEqual({ target_wire_id: wire, target_wire_id_2: null });
    });

    it("leaves exactly one validated SET NULL key per column", async () => {
      await migrate(through);
      const { rows } = await client.query(`
        SELECT conname, confdeltype, convalidated FROM pg_constraint
        WHERE conrelid = 'turns'::regclass AND confrelid = 'wires'::regclass
        ORDER BY conname
      `);
      expect(rows).toEqual([
        { conname: "turns_target_wire_id_2_fkey", confdeltype: "n", convalidated: true },
        { conname: "turns_target_wire_id_fkey", confdeltype: "n", convalidated: true },
      ]);
    });
  });
});
