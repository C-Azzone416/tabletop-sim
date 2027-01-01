import { randomUUID } from "crypto";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../../db/migration-runner.js";
import { EXPECTED_MIGRATIONS } from "../src/db/migrations.js";
import { migrationDatabaseUrl } from "./migration-db-url.js";

// The whole deal is one INSERT ... SELECT over JSON, so only a real Postgres
// can show the types, the order and the row count are right. Opt-in, like
// leave-after-wire-targeted.test.ts. See docs/local-dev.md.
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
const databaseUrl = migrationDatabaseUrl();

describe.skipIf(!databaseUrl)("dealing a mission in disposable Postgres", () => {
  let client: Client;
  let schema: string;

  beforeEach(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    schema = `deal_test_${randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await runMigrations(
      { query: (text, params) => client.query(text, params) }, migrationsDir, EXPECTED_MIGRATIONS, { log: () => {} },
    );
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.stubEnv("ENABLE_DEV_SEED", "true"); // every mission unlocked
    vi.stubEnv("NODE_ENV", "test");
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  const savedWires = async (gameId: string) => (await client.query(
    "SELECT id, player_id, value, color, rack_position, stand, status FROM wires WHERE game_id = $1 ORDER BY player_id, rack_position",
    [gameId],
  )).rows;

  it.each([[1, 24], [4, 49], [5, 50], [8, 50]])(
    "Given four ready players, When mission %i starts, Then all %i dealt wires are saved exactly as returned",
    async (mission, total) => {
      const engine = await import("../src/engine/game-engine.js");
      const { game, player } = await engine.createGame("Host", "wire-game", 4);
      const seats = [player];
      for (const name of ["B", "C", "D"]) seats.push((await engine.joinGame(game.joinCode, name)).player);
      for (const seat of seats) await engine.executePlayerReady(game.id, seat.id);

      const { wires } = await engine.startGame(game.id, player.id, mission);

      expect(wires).toHaveLength(total);
      const byId = new Map(wires.map((wire) => [wire.id, wire]));
      for (const row of await savedWires(game.id)) {
        expect(byId.get(row.id)).toEqual({
          id: row.id, gameId: game.id, playerId: row.player_id, value: row.value,
          color: row.color, rackPosition: row.rack_position, stand: row.stand, status: "hidden",
        });
        byId.delete(row.id);
      }
      expect(byId.size).toBe(0);

      for (const seat of seats) {
        const rack = wires.filter((wire) => wire.playerId === seat.id);
        expect(rack.map((wire) => wire.rackPosition)).toEqual(rack.map((_, i) => i + 1));
        const values = rack.map((wire) => Number(wire.value));
        expect(values).toEqual([...values].sort((a, b) => a - b));
      }
    },
  );

  it("Given two ready players in a larger room, When a mission starts, Then each hand is saved as two separately sorted stands", async () => {
    const engine = await import("../src/engine/game-engine.js");
    const { game, player } = await engine.createGame("Host", "wire-game", 3);
    const { player: guest } = await engine.joinGame(game.joinCode, "B");
    for (const seat of [player, guest]) await engine.executePlayerReady(game.id, seat.id);

    await engine.startGame(game.id, player.id, 5);

    const rows = await savedWires(game.id);
    for (const seat of [player, guest]) {
      const hand = rows.filter((row) => row.player_id === seat.id);
      expect(hand.map((row) => row.stand)).toEqual([...Array(13).fill(1), ...Array(12).fill(2)]);
      for (const stand of [1, 2]) {
        const values = hand.filter((row) => row.stand === stand).map((row) => Number(row.value));
        expect(values).toEqual([...values].sort((a, b) => a - b));
      }
    }
  });

  it("Given a room dealt before stands were stored, When the migration runs, Then its wires load as one unchanged row", async () => {
    const engine = await import("../src/engine/game-engine.js");
    const wiresDb = await import("../src/db/wires.js");
    const { game, player } = await engine.createGame("Host", "wire-game", 3);
    // The table as it was before migration 021, with a hand saved in it.
    await client.query("ALTER TABLE wires DROP COLUMN stand");
    await client.query("DELETE FROM _migrations WHERE name = '021_wire_stand.sql'");
    for (const [i, value] of ["1", "4", "4.1", "5"].entries()) {
      await client.query(
        "INSERT INTO wires (game_id, player_id, value, color, rack_position) VALUES ($1, $2, $3, $4, $5)",
        [game.id, player.id, value, value === "4.1" ? "yellow" : "blue", i + 1],
      );
    }

    await runMigrations(
      { query: (text, params) => client.query(text, params) }, migrationsDir, EXPECTED_MIGRATIONS, { log: () => {} },
    );

    const wires = await wiresDb.getWiresByGameId(game.id);
    expect(wires.map((w) => [w.value, w.rackPosition, w.stand])).toEqual([["1", 1, 1], ["4", 2, 1], ["4.1", 3, 1], ["5", 4, 1]]);
  });

  it("Given a lost mission, When the next one starts, Then only the new deal is left", async () => {
    const engine = await import("../src/engine/game-engine.js");
    const { game, player } = await engine.createGame("Host", "wire-game", 4);
    await engine.joinGame(game.joinCode, "B");
    const { rows } = await client.query("SELECT id FROM players WHERE game_id = $1", [game.id]);
    for (const row of rows) await engine.executePlayerReady(game.id, row.id);
    const first = await engine.startGame(game.id, player.id, 1);
    await client.query("UPDATE games SET status = 'lost', detonator_position = 1 WHERE id = $1", [game.id]);

    const next = await engine.executeNextMission(game.id, player.id, 3);

    expect(next.game).toMatchObject({ status: "setup", mission: 3, detonatorPosition: 0, currentTurnPlayerId: player.id });
    const saved = (await savedWires(game.id)).map((row) => row.id);
    expect(saved.sort()).toEqual(next.wires.map((wire) => wire.id).sort());
    expect(first.wires.some((wire) => saved.includes(wire.id))).toBe(false);
  });
});
