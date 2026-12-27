import { randomUUID } from "crypto";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../../db/migration-runner.js";
import { EXPECTED_MIGRATIONS } from "../src/db/migrations.js";
import { migrationDatabaseUrl } from "./migration-db-url.js";

// #520 — leaving a Wire Game failed on a foreign key once the leaver's wires
// appeared in the turn log. Only a real Postgres enforces that, so these run
// the real engine and db modules against one. Opt-in through its own
// variable, never DATABASE_URL, so a plain `npm test` cannot reach a
// developer's database. See docs/local-dev.md.

const MIGRATION = "020_turn_wire_refs_set_null.sql";
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");

const databaseUrl = migrationDatabaseUrl();

it.runIf(process.env.GITHUB_ACTIONS)("CI provides a database, so the tests below are not skipped there", () => {
  expect(databaseUrl).toBeTruthy();
});

describe.skipIf(!databaseUrl)("room persistence in disposable Postgres", () => {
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

  // The app pool and the independent client above share only this test's
  // schema. Load the pool after setting the search path.
  async function loadEngine() {
    await migrate(EXPECTED_MIGRATIONS);
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.resetModules();
    return import("../src/engine/game-engine.js");
  }

  it("locks just the room before mutation, until rollback or commit", async () => {
    const engine = await loadEngine();
    const { gameAction, sql } = await import("../src/db/client.js");
    const { game } = await engine.createGame("Host", "wire-game", 4);
    const { game: other } = await engine.createGame("Other", "wire-game", 4);
    const lock = (id: string) => client.query("SELECT max_players FROM games WHERE id = $1 FOR UPDATE NOWAIT", [id]);
    const resize = gameAction(async (id, fail: boolean) => {
      await expect(lock(id)).rejects.toMatchObject({ code: "55P03" });
      expect((await lock(other.id)).rowCount).toBe(1);
      await sql`UPDATE games SET max_players = ${5} WHERE id = ${id}`;
      const read = await client.query("SELECT max_players FROM games WHERE id = $1", [id]);
      expect(read.rows[0].max_players).toBe(4);
      if (fail) throw new Error("abort resize");
    });

    await expect(resize(game.id, true)).rejects.toThrow("abort resize");
    expect((await lock(game.id)).rows[0].max_players).toBe(4);
    await resize(game.id, false);
    expect((await lock(game.id)).rows[0].max_players).toBe(5);
  });

  it("rolls back a failed second Flip score and applies competing retries only once", async () => {
    const engine = await loadEngine();
    const { buildFlipGameState, flipCards } = await import("@tabletop/game-flip");
    const { executeFlipAction, flipDecisionId } = await import("../src/ws/flip-actions.js");
    const db = await import("../src/db/flip-games.js");
    const { game, player: a } = await engine.createGame("A", "flip", 3);
    const { player: b } = await engine.joinGame(game.joinCode, "B");
    const { player: c } = await engine.joinGame(game.joinCode, "C");
    for (const p of [a, b, c]) await engine.executePlayerReady(game.id, p.id);
    await engine.startFlipRoom(game.id, a.id);
    const before = buildFlipGameState({
      players: [a, b, c],
      hands: { [a.id]: flipCards(["4"]), [b.id]: flipCards(["5"]), [c.id]: flipCards(["6"]) },
      statuses: { [b.id]: "frozen", [c.id]: "frozen" },
      turnPlayerId: a.id,
    });
    // Force a real foreign-key failure on the second history row.
    const invalid = { ...before, players: before.players.map(p => p.id === b.id ? { ...p, id: randomUUID() } : p) };
    const freeze = () => executeFlipAction(game.id, a.id, { kind: "freeze", decisionId: flipDecisionId(before) });
    await db.saveFlipGameState(game.id, invalid);
    await expect(freeze()).rejects.toMatchObject({ code: "23503" });
    expect(await db.getFlipGameState(game.id)).toEqual(invalid);
    expect(await db.getFlipRoundScores(game.id)).toEqual([]);

    await db.saveFlipGameState(game.id, before);
    expect((await Promise.all([freeze(), freeze()])).filter(Boolean)).toHaveLength(1);
    const rows = await db.getFlipRoundScores(game.id);
    expect(rows.map(row => row.score).sort()).toEqual([4, 5, 6]);
    expect(rows.every(row => row.breakdown?.total === row.score)).toBe(true);
  });

  describe("leaveGame", () => {
    async function startWireGame() {
      const engine = await loadEngine();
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
