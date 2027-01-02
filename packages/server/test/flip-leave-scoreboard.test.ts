import { randomUUID } from "crypto";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { Client } from "pg";
import type { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../../db/migration-runner.js";
import { EXPECTED_MIGRATIONS } from "../src/db/migrations.js";
import { migrationDatabaseUrl } from "./migration-db-url.js";

// #471 — a departed Flip player stays on the scoreboard, marked as left, with
// the rounds they finished. Deleting a player cascades to their score rows,
// which only a real Postgres does, so these run against one. Opt-in through
// its own variable, as in leave-after-wire-targeted.test.ts.

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
const databaseUrl = migrationDatabaseUrl();

describe.skipIf(!databaseUrl)("Flip scoreboard when a player leaves (#471)", () => {
  let client: Client;
  let schema: string;

  beforeEach(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    schema = `flip_leave_test_${randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await runMigrations(
      { query: (text, params) => client.query(text, params) }, migrationsDir, EXPECTED_MIGRATIONS, { log: () => {} },
    );
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    vi.stubEnv("DATABASE_URL", url.toString());
    vi.resetModules();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  // Four players who have finished round 1 with 4, 5, 6 and 7 points.
  async function finishedFirstRound() {
    const engine = await import("../src/engine/game-engine.js");
    const db = await import("../src/db/flip-games.js");
    const { executeFlipAction } = await import("../src/ws/flip-actions.js");
    const { groupRoundsByPlayer, toFlipTableView } = await import("../src/ws/flip-view.js");
    const { buildFlipGameState, flipCards } = await import("@tabletop/game-flip");

    const { game, player: host } = await engine.createGame("Host", "flip", 5);
    const guests = [];
    for (const name of ["Ana", "Ben", "Cara"]) guests.push((await engine.joinGame(game.joinCode, name)).player);
    const [ana, ben, cara] = guests;
    const all = [host, ana, ben, cara];
    for (const p of all) await engine.executePlayerReady(game.id, p.id);
    await engine.startFlipRoom(game.id, host.id);
    await db.saveFlipGameState(game.id, buildFlipGameState({
      players: all,
      hands: Object.fromEntries(all.map((p, i) => [p.id, flipCards([String(i + 4)])])),
      statuses: { [ana.id]: "frozen", [ben.id]: "frozen", [cara.id]: "frozen" },
      turnPlayerId: host.id,
    }));
    await executeFlipAction(game.id, host.id, { kind: "freeze" });

    // What every remaining player is sent: [name, status, finished round scores].
    const scoreboard = async () => {
      const state = await db.getFlipGameState(game.id) as Parameters<typeof toFlipTableView>[0];
      const view = toFlipTableView(state, groupRoundsByPlayer(await db.getFlipRoundScores(game.id)));
      return view.players.map((p) => [p.name, p.status, p.rounds.map((r) => r.score)]);
    };
    return { engine, db, game, host, ana, ben, cara, scoreboard, buildFlipGameState, flipCards, executeFlipAction };
  }

  it("Given a finished round, When a player leaves between rounds, Then their row stays, marked left, with its score", async () => {
    const { engine, game, cara, scoreboard } = await finishedFirstRound();
    const before = await scoreboard();

    await engine.leaveGame(game.id, cara.id);

    expect(before[3]).toEqual(["Cara", "active", [7]]);
    expect(await scoreboard()).toEqual([...before.slice(0, 3), ["Cara", "left", [7]]]);
  });

  it("Given a second round under way, When a player leaves mid-round, Then they keep round 1 and score nothing for round 2", async () => {
    const { engine, db, game, host, ana, ben, cara, scoreboard, buildFlipGameState, flipCards, executeFlipAction } =
      await finishedFirstRound();
    await db.saveFlipGameState(game.id, buildFlipGameState({
      players: [host, ana, ben, cara],
      hands: { [host.id]: flipCards(["1"]), [ana.id]: flipCards(["2"]), [ben.id]: flipCards(["3"]), [cara.id]: flipCards(["12"]) },
      statuses: { [ana.id]: "frozen", [ben.id]: "frozen" },
      totalScores: { [host.id]: 4, [ana.id]: 5, [ben.id]: 6, [cara.id]: 7 },
      turnPlayerId: host.id,
      roundNumber: 2,
    }));

    await engine.leaveGame(game.id, cara.id);
    expect((await scoreboard())[3]).toEqual(["Cara", "left", [7]]);

    await executeFlipAction(game.id, host.id, { kind: "freeze" });
    expect(await scoreboard()).toEqual([
      ["Host", "active", [4, 1]], ["Ana", "active", [5, 2]], ["Ben", "active", [6, 3]], ["Cara", "left", [7]],
    ]);
  });

  it("Given a player who left, When they try to come back, Then they are refused and their row still reads left with its score", async () => {
    const { engine, game, cara, scoreboard } = await finishedFirstRound();
    await engine.leaveGame(game.id, cara.id);
    const afterLeaving = await scoreboard();

    await expect(engine.joinGame(game.joinCode, "Cara")).rejects.toThrow("Game already started");

    expect(await scoreboard()).toEqual(afterLeaving);
    expect(afterLeaving[3]).toEqual(["Cara", "left", [7]]);
  });

  describe("a dropped connection", () => {
    const socket = () => ({ readyState: 1, send: vi.fn(), close: vi.fn() }) as unknown as WebSocket;

    async function dropped() {
      const game = await finishedFirstRound();
      const connections = await import("../src/ws/connection-manager.js");
      const { handleDisconnect, DISCONNECT_GRACE_MS } = await import("../src/ws/message-handler.js");
      const first = socket();
      connections.registerConnection(first, game.cara.id, game.game.id);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      handleDisconnect(first);
      return { ...game, connections, graceMs: DISCONNECT_GRACE_MS };
    }

    it("Given a dropped connection, When the player comes back in time, Then they are never marked left and keep their score", async () => {
      const { game, cara, scoreboard, connections, graceMs } = await dropped();

      vi.advanceTimersByTime(graceMs - 1);
      // The same two steps the server's reconnect takes.
      expect(connections.cancelPendingLeave(cara.id)).toBe(true);
      connections.registerConnection(socket(), cara.id, game.id);
      vi.advanceTimersByTime(graceMs);
      vi.useRealTimers();

      const { inRoomOrder } = await import("../src/ws/room-queue.js");
      expect((await inRoomOrder(game.id, scoreboard))[3]).toEqual(["Cara", "active", [7]]);
    });

    it("Given a dropped connection, When the player does not come back in time, Then they are marked left with their score", async () => {
      const { scoreboard, graceMs } = await dropped();

      vi.advanceTimersByTime(graceMs);
      vi.useRealTimers();

      await vi.waitFor(async () => expect((await scoreboard())[3]).toEqual(["Cara", "left", [7]]), { timeout: 5_000 });
    });
  });
});
