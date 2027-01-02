import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildFlipGameState, flipCards } from "@tabletop/game-flip";
import { makeGame, makePlayer, makeWire, makeTurn, resetIds } from "./fixtures.js";
import { MISSION_CONFIGS } from "@tabletop/shared";
import { dealWires } from "../src/engine/wire-dealer.js";
import { broadcastGameState } from "../src/ws/state-broadcaster.js";

vi.mock("../src/ws/message-handler.js", () => ({ FLIP_TURN_TIMEOUT_MS: 45_000, FLIP_DEV_TURN_TIMEOUT_MS: 600_000 }));
vi.mock("../src/ws/connection-manager.js", () => ({
  getGameSockets: vi.fn(() => new Map()),
  sendToPlayer: vi.fn(),
  getLobbyConfig: vi.fn(() => null),
}));

// Mock all DB modules
vi.mock("../src/db/client.js", () => ({ gameAction: (fn: unknown) => fn }));
vi.mock("../src/db/games.js", () => ({
  createGame: vi.fn(),
  getGameById: vi.fn(),
  getGameByJoinCode: vi.fn(),
  getGameCreatedVia: vi.fn(),
  updateGameStatus: vi.fn(),
  updateGameCaptain: vi.fn(),
  updateCurrentTurn: vi.fn(),
  updateDetonator: vi.fn(),
  updateDetonatorMax: vi.fn(),
  updateMission: vi.fn(),
  updateMaxPlayers: vi.fn(),
  setPendingDualCut: vi.fn(),
  clearPendingDualCut: vi.fn(),
  deleteGame: vi.fn(),
}));

vi.mock("../src/db/players.js", () => ({
  createPlayer: vi.fn(),
  getPlayersByGameId: vi.fn(),
  getPlayerById: vi.fn(),
  getPlayerProfileId: vi.fn(),
  getPlayerProfileIdsByGameId: vi.fn(),
  markDoubleDetectorUsed: vi.fn(),
  resetDoubleDetectorForGame: vi.fn(),
  deletePlayer: vi.fn(),
  renumberSeats: vi.fn(),
  resetReadyAndSetupForGame: vi.fn(),
}));

vi.mock("../src/db/wires.js", () => ({
  createWires: vi.fn(),
  getWireById: vi.fn(),
  getWiresByGameId: vi.fn(),
  getWiresByPlayerId: vi.fn(),
  getWiresByValueAndGame: vi.fn(),
  getWiresByValueColorAndGame: vi.fn(),
  getWiresByColorAndGame: vi.fn(),
  revealRedWires: vi.fn(),
  revealRedWiresForPlayer: vi.fn(),
  updateWireStatus: vi.fn(),
  deleteByGameId: vi.fn(),
}));

vi.mock("../src/db/tokens.js", () => ({
  createInfoToken: vi.fn(),
  createValidationToken: vi.fn(),
  getInfoTokensByGameId: vi.fn(),
  getValidationTokensByGameId: vi.fn(),
  deleteValidationTokensByGameId: vi.fn(),
}));

vi.mock("../src/db/turns.js", () => ({
  createTurn: vi.fn(),
  updateTurnResult: vi.fn(),
  deleteByGameId: vi.fn(),
}));

vi.mock("../src/db/outcomes.js", () => ({
  upsertMissionOutcome: vi.fn(),
  getMissionOutcomesByProfileId: vi.fn(),
}));

vi.mock("../src/db/candidates.js", () => ({
  createWireCandidate: vi.fn(),
  getWireCandidatesByGameId: vi.fn(),
  deleteByGameId: vi.fn(),
}));

vi.mock("../src/db/flip-games.js", () => ({
  getFlipGameState: vi.fn(),
  saveFlipGameState: vi.fn(),
  recordFlipRoundScores: vi.fn(),
  getFlipRoundScores: vi.fn(),
}));

import * as gamesDb from "../src/db/games.js";
import * as flipGamesDb from "../src/db/flip-games.js";
import * as playersDb from "../src/db/players.js";
import * as wiresDb from "../src/db/wires.js";
import * as tokensDb from "../src/db/tokens.js";
import * as turnsDb from "../src/db/turns.js";
import * as candidatesDb from "../src/db/candidates.js";
import * as outcomesDb from "../src/db/outcomes.js";
import * as engine from "../src/engine/game-engine.js";
import * as connections from "../src/ws/connection-manager.js";

const mockGamesDb = vi.mocked(gamesDb);
const mockPlayersDb = vi.mocked(playersDb);
const mockWiresDb = vi.mocked(wiresDb);
const mockTokensDb = vi.mocked(tokensDb);
const mockTurnsDb = vi.mocked(turnsDb);
const mockCandidatesDb = vi.mocked(candidatesDb);
const mockOutcomesDb = vi.mocked(outcomesDb);
const mockFlipGamesDb = vi.mocked(flipGamesDb);

describe("game-engine", () => {
  beforeEach(() => {
    resetIds();
    vi.clearAllMocks();
    mockFlipGamesDb.getFlipRoundScores.mockResolvedValue([]);
    // endGame (#170) fetches seated profile ids and created_via on every
    // won/lost transition; default to none / 'lobby' so existing win/loss
    // tests run unchanged.
    mockPlayersDb.getPlayerProfileIdsByGameId.mockResolvedValue([]);
    mockGamesDb.getGameCreatedVia.mockResolvedValue("lobby");
    // #179 — unlock check no-ops when the captain has no profileId, so
    // existing startGame/executeNextMission tests (mission 1, always
    // unlocked) run unchanged unless a test opts in below.
    mockPlayersDb.getPlayerProfileId.mockResolvedValue(null);
    delete process.env.ENABLE_DEV_SEED;
  });

  describe("full deals and saved rooms (#554)", () => {
    afterEach(() => vi.resetAllMocks());
    // Stateful mocked persistence: actions and reconnect projections read the
    // same rows, including the status writes made by each preceding action.
    function storedRoom(wires: ReturnType<typeof makeWire>[], mission: number, playerIds = ["p1", "p2", "p3"]) {
      let game = makeGame({ id: "g1", mission, status: "active", captainId: "p1", currentTurnPlayerId: "p1" });
      const players = playerIds.map((id, seatOrder) => makePlayer({ id, gameId: "g1", seatOrder }));
      mockGamesDb.getGameById.mockImplementation(async () => game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockWiresDb.getWiresByGameId.mockImplementation(async () => wires);
      mockWiresDb.getWireById.mockImplementation(async id => wires.find(w => w.id === id) ?? null);
      mockWiresDb.getWiresByValueAndGame.mockImplementation(async (_gameId, value) => wires.filter(w => w.value === value));
      mockWiresDb.getWiresByColorAndGame.mockImplementation(async (_gameId, color) => wires.filter(w => w.color === color));
      mockWiresDb.getWiresByValueColorAndGame.mockImplementation(async (_gameId, value, color) => wires.filter(w => w.value === value && w.color === color));
      mockWiresDb.updateWireStatus.mockImplementation(async (id, status) => {
        const wire = wires.find(w => w.id === id)!;
        wire.status = status;
        return wire;
      });
      mockGamesDb.updateGameStatus.mockImplementation(async (_gameId, status) => (game = { ...game, status }));
      mockGamesDb.updateCurrentTurn.mockImplementation(async (_gameId, currentTurnPlayerId) => (game = { ...game, currentTurnPlayerId }));
      mockGamesDb.clearPendingDualCut.mockImplementation(async () => (game = {
        ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null,
      }));
      mockTurnsDb.createTurn.mockImplementation(async () => makeTurn({ gameId: "g1" }));
      mockPlayersDb.getPlayerById.mockImplementation(async id => players.find(p => p.id === id) ?? null);
      mockWiresDb.getWiresByPlayerId.mockImplementation(async id => wires.filter(w => w.playerId === id));
      mockWiresDb.revealRedWiresForPlayer.mockImplementation(async (_gameId, id) => {
        const reds = wires.filter(w => w.playerId === id && w.color === "red" && w.status === "hidden");
        for (const red of reds) red.status = "revealed";
        return reds;
      });
      mockGamesDb.setPendingDualCut.mockImplementation(async (_gameId, pendingDualCutProposerId, pendingDualCutWireId, pendingDualCutGuessedValue) => (game = {
        ...game, pendingDualCutProposerId, pendingDualCutWireId, pendingDualCutGuessedValue,
      }));
      mockGamesDb.updateDetonator.mockImplementation(async (_gameId, detonatorPosition) => (game = { ...game, detonatorPosition }));
      return { game: () => game, setGame: (next: typeof game) => { game = next; } };
    }

    function oldRoom() {
      // A valid old 28-wire M4 draw: 27 blue, including short groups of
      // 1/2/3 copies, and one yellow. Keep each historical rack at 14/7/7.
      const values = ["1", "2", "2", "3", "3", "3", ...[4, 5, 6, 7, 8].flatMap(v => Array(4).fill(String(v))), "9"];
      const wires = values.map((value, i) => makeWire({
        gameId: "g1", value, playerId: i < 14 ? "p1" : i < 21 ? "p2" : "p3",
        rackPosition: i < 14 ? i + 1 : i < 21 ? i - 13 : i - 20,
        status: i < 6 ? "hidden" : "cut",
      }));
      wires.push(makeWire({ gameId: "g1", value: "5.1", color: "yellow", playerId: "p1", rackPosition: 14, status: "hidden" }));
      // Move the last blue in p1's rack to p3 so the saved totals remain 14/7/7.
      for (const wire of wires.filter(w => w.playerId === "p3")) wire.rackPosition++;
      wires[13].playerId = "p3";
      wires[13].rackPosition = 1;
      return { wires, ...storedRoom(wires, 4) };
    }

    it.each([4, 5, 6, 7, 8].flatMap(mission => [0, 1].map(remaining => ({ mission, remaining }))))(
      "Given a mission $mission full deal, When a dual cut leaves $remaining blue copies uncut, Then validation requires all four",
      async ({ mission, remaining }) => {
        const wires = dealWires(["p1", "p2", "p3"], "p1", mission).wires.map(w => makeWire({ ...w, gameId: "g1", status: "cut" }));
        const group = wires.filter(w => w.color === "blue" && w.value === "7");
        expect(group).toHaveLength(4);
        const room = storedRoom(wires, mission);
        Object.assign(group[0], { playerId: "p1", status: "hidden" });
        Object.assign(group[1], { playerId: "p2", status: "revealed" });
        if (remaining) Object.assign(group[2], { playerId: "p3", status: "hidden" });
        room.setGame({ ...room.game(), pendingDualCutProposerId: "p1", pendingDualCutWireId: group[1].id, pendingDualCutGuessedValue: "7" });

        const result = await engine.executeCompleteDualCut("g1", "p1", group[0].id);

        expect(result.updatedWires).toHaveLength(2);
        expect(group.filter(w => w.status !== "cut")).toHaveLength(remaining);
        if (remaining) expect(mockTokensDb.createValidationToken).not.toHaveBeenCalled();
        else expect(mockTokensDb.createValidationToken).toHaveBeenCalledWith("g1", "7", "blue");
      }
    );

    describe.each([4, 5, 6, 7, 8].flatMap(mission => [2, 3, 4, 5].map(seats => ({ mission, seats }))))("mission $mission with $seats players", ({ mission, seats }) => {
      function deal() {
        const ids = ["p1", "p2", "p3", "p4", "p5"].slice(0, seats);
        const wires = dealWires(ids, "p1", mission).wires.map(w => makeWire({ ...w, gameId: "g1", status: "hidden" }));
        const room = storedRoom(wires, mission, ids);
        room.setGame({ ...room.game(), detonatorPosition: 0, detonatorMax: MISSION_CONFIGS[mission].detonator[seats] });
        return { wires, ...room };
      }

      it("Given a full deal, When the players cut every blue and yellow wire, Then they win with no red wire cut", async () => {
        const { wires, game } = deal();
        const open = () => wires.filter(w => w.color !== "red" && w.status === "hidden");
        // Each round is one turn: a solo cut if the player holds the rest of
        // something, otherwise a right guess at someone else's wire.
        while (open().length) {
          expect(game().status).toBe("active");
          const me = game().currentTurnPlayerId!;
          const mine = open().filter(w => w.playerId === me);
          const scope = (w: typeof mine[number]) => open().filter(o => (w.color === "yellow" ? o.color === "yellow" : o.value === w.value));
          const whole = mine.find(w => scope(w).every(o => o.playerId === me));
          if (whole) {
            await engine.executeSoloCut("g1", me, whole.color === "yellow" ? "YELLOW" : whole.value!);
            continue;
          }
          const target = scope(mine[0]).find(o => o.playerId !== me)!;
          await engine.executeProposeDualCut("g1", me, target.id, mine[0].value!);
          await engine.executeRespondDualCut("g1", target.playerId, true);
          await engine.executeCompleteDualCut("g1", me, mine[0].id);
        }

        expect(game().status).toBe("won");
        expect(game().detonatorPosition).toBe(0);
        const reds = wires.filter(w => w.color === "red");
        expect(reds).toHaveLength(mission === 4 ? 0 : 1);
        for (const red of reds) expect(red.status).not.toBe("cut");
      });

      it("Given a full deal, When wrong guesses use up every life, Then they lose", async () => {
        const { wires, game } = deal();
        const lives = game().detonatorMax;
        for (let wrong = 1; wrong <= lives; wrong++) {
          expect(game().status).toBe("active");
          const me = game().currentTurnPlayerId!;
          const target = wires.find(w => w.color === "blue" && w.playerId !== me && wires.some(o => o.playerId === me && o.color === "blue" && o.value !== w.value))!;
          const guess = wires.find(w => w.color === "blue" && w.playerId === me && w.value !== target.value && w.value !== null)!;
          await engine.executeProposeDualCut("g1", me, target.id, guess.value!);
          await engine.executeRespondDualCut("g1", target.playerId, false);
        }
        expect(game().status).toBe("lost");
      });

      it.runIf(mission > 4)("Given only red wires and one blue pair are left, When the red wire is guessed at, Then they lose", async () => {
        const { wires, game } = deal();
        for (const w of wires) if (w.color !== "red") w.status = "cut";
        const red = wires.find(w => w.color === "red")!;
        const [mine, theirs] = wires.filter(w => w.value === "1");
        Object.assign(mine, { playerId: "p1", status: "hidden" });
        Object.assign(theirs, { playerId: "p2", status: "hidden" });
        red.playerId = "p2";

        await engine.executeProposeDualCut("g1", "p1", red.id, "1");
        await engine.executeRespondDualCut("g1", "p2", false);

        expect(game().status).toBe("lost");
      });
    });

    it.each(["hidden", "revealed"] as const)("Given a %s red wire and one blue pair are left, When only the pair's first half is shown, Then the game goes on until both are cut", async (status) => {
      const pair = ["p1", "p2"].map(playerId => makeWire({ gameId: "g1", playerId, value: "1", status: "hidden" }));
      const red = makeWire({ gameId: "g1", playerId: "p2", value: "3.5", color: "red", status });
      const { game } = storedRoom([...pair, red], 5);

      await engine.executeProposeDualCut("g1", "p1", pair[1].id, "1");
      await engine.executeRespondDualCut("g1", "p2", true);
      expect(game().status).toBe("active");

      await engine.executeCompleteDualCut("g1", "p1", pair[0].id);
      expect(game().status).toBe("won");
      expect(red.status).toBe(status);
    });

    async function winOldRoom() {
      const room = oldRoom();
      for (const value of ["1", "2", "3", "YELLOW"]) await engine.executeSoloCut("g1", "p1", value);
      expect(room.game().status).toBe("won");
      return room;
    }

    it("Given a saved 28-wire mission 4 room, When players reconnect and finish cutting, Then the board loads unchanged, short numbers stay unvalidated and the mission is won", async () => {
      const room = oldRoom();
      const saved = room.wires.map(w => ({ ...w }));
      vi.mocked(connections.getGameSockets).mockReturnValue(new Map(["p1", "p2", "p3"].map(id => [id, {} as never])));
      mockTokensDb.getInfoTokensByGameId.mockResolvedValue([]);
      mockTokensDb.getValidationTokensByGameId.mockResolvedValue([]);
      mockCandidatesDb.getWireCandidatesByGameId.mockResolvedValue([]);

      await broadcastGameState("g1", room.game());

      expect(connections.sendToPlayer).toHaveBeenCalledTimes(3);
      for (const [gameId, playerId, message] of vi.mocked(connections.sendToPlayer).mock.calls) {
        expect(gameId).toBe("g1");
        expect(message.type).toBe("game_state");
        if (message.type !== "game_state" || !("wires" in message)) throw new Error("Expected reconnect board");
        expect(message.wires).toHaveLength(28);
        expect(message.wires.map(w => w.id)).toEqual(saved.map(w => w.id));
        expect(message.wires.filter(w => w.playerId === playerId)).toEqual(saved.filter(w => w.playerId === playerId));
      }
      expect(room.wires).toEqual(saved);
      for (const value of ["1", "2", "3", "YELLOW"]) {
        const result = await engine.executeSoloCut("g1", "p1", value);
        expect(result.updatedWires.length).toBeGreaterThan(0);
      }
      expect(room.game().status).toBe("won");
      expect(room.wires).toHaveLength(28);
      expect(room.wires.every(w => w.status === "cut")).toBe(true);
      expect(mockWiresDb.createWires).not.toHaveBeenCalled();
      expect(mockWiresDb.deleteByGameId).not.toHaveBeenCalled();
      expect(mockTokensDb.createValidationToken.mock.calls).toEqual([["g1", "5.1", "yellow"]]);
    });

    it("Given a won saved 28-wire mission 4 room, When the captain starts the next mission, Then a fresh full deal replaces it", async () => {
      const room = await winOldRoom();
      const oldIds = new Set(room.wires.map(w => w.id));
      mockGamesDb.updateMission.mockImplementation(async (_gameId, mission) => {
        room.setGame({ ...room.game(), mission });
        return room.game();
      });
      mockGamesDb.updateDetonatorMax.mockImplementation(async (_gameId, detonatorMax) => {
        room.setGame({ ...room.game(), detonatorMax });
        return room.game();
      });
      mockWiresDb.deleteByGameId.mockImplementation(async () => { room.wires.length = 0; });
      mockWiresDb.createWires.mockImplementation(async (_gameId, dealt) => {
        room.wires.push(...dealt.map(w => makeWire({ ...w, gameId: "g1" })));
        return room.wires;
      });

      const result = await engine.executeNextMission("g1", "p1", 5);

      expect(result.game.mission).toBe(5);
      expect(result.game.status).toBe("setup");
      expect(mockWiresDb.deleteByGameId).toHaveBeenCalledWith("g1");
      expect(mockWiresDb.createWires).toHaveBeenCalledTimes(1);
      expect(result.wires).toHaveLength(50);
      expect(result.wires.some(w => oldIds.has(w.id))).toBe(false);
      for (let value = 1; value <= 12; value++) expect(result.wires.filter(w => w.color === "blue" && w.value === String(value))).toHaveLength(4);
      expect(result.wires.filter(w => w.color === "yellow")).toHaveLength(1);
      expect(result.wires.filter(w => w.color === "red")).toHaveLength(1);
    });
  });

  describe("createGame", () => {
    it("creates a game and assigns the creator as captain", async () => {
      const game = makeGame({ id: "g1", maxPlayers: 4 });
      const player = makePlayer({ id: "p1", gameId: "g1", name: "Alice" });
      const captainGame = { ...game, captainId: "p1" };

      mockGamesDb.createGame.mockResolvedValue(game);
      mockPlayersDb.createPlayer.mockResolvedValue(player);
      mockGamesDb.updateGameCaptain.mockResolvedValue(captainGame);

      const result = await engine.createGame("Alice", "wire-game", 4);

      expect(result.game.captainId).toBe("p1");
      expect(result.player.name).toBe("Alice");
      expect(mockGamesDb.createGame).toHaveBeenCalledWith(expect.any(String), "wire-game", 4, 1, "lobby");
      expect(mockPlayersDb.createPlayer).toHaveBeenCalledWith("g1", "Alice", 0, undefined);
      expect(mockGamesDb.updateGameCaptain).toHaveBeenCalledWith("g1", "p1");
    });

    it("accepts a host-chosen count anywhere in the game's registry range, not just its ceiling", async () => {
      const game = makeGame({ id: "g1", gameType: "flip", maxPlayers: 3 });
      const player = makePlayer({ id: "p1", gameId: "g1", name: "Alice" });
      mockGamesDb.createGame.mockResolvedValue(game);
      mockPlayersDb.createPlayer.mockResolvedValue(player);
      mockGamesDb.updateGameCaptain.mockResolvedValue({ ...game, captainId: "p1" });

      await engine.createGame("Alice", "flip", 3);

      expect(mockGamesDb.createGame).toHaveBeenCalledWith(expect.any(String), "flip", 3, 1, "lobby");
    });

    // #437 — the actual security gate. A count outside the registry's
    // [min, max] for gameType must never reach the database, regardless of
    // what asked for it: a real client's create_game or the dev seed both
    // go through this one function.
    describe("rejects a player count outside the game's registry bounds (#437)", () => {
      it("above the maximum", async () => {
        // #435 — wire-game's registry max is now 5.
        await expect(engine.createGame("Alice", "wire-game", 6)).rejects.toThrow("Invalid player count");
        expect(mockGamesDb.createGame).not.toHaveBeenCalled();
      });

      it("below the minimum", async () => {
        // #435 — wire-game's registry min is now 3 (2-player path parked,
        // not deleted — see game-registry.ts).
        await expect(engine.createGame("Alice", "wire-game", 2)).rejects.toThrow("Invalid player count");
        expect(mockGamesDb.createGame).not.toHaveBeenCalled();
      });

      // #436 — Flip's floor moved from 2 to 3. A 2-player Flip room must be
      // impossible to create directly, not just blocked by the UI's picker
      // range — this is the actual security gate, not a client convenience.
      it("a 2-player Flip room, below Flip's raised floor of 3 (#436)", async () => {
        await expect(engine.createGame("Alice", "flip", 2)).rejects.toThrow("Invalid player count");
        expect(mockGamesDb.createGame).not.toHaveBeenCalled();
      });

      it("a non-integer", async () => {
        await expect(engine.createGame("Alice", "wire-game", 2.5)).rejects.toThrow("Invalid player count");
        expect(mockGamesDb.createGame).not.toHaveBeenCalled();
      });

      it("a game type absent from the registry", async () => {
        await expect(
          engine.createGame("Alice", "checkers" as unknown as "wire-game", 4),
        ).rejects.toThrow("Unknown game type");
        expect(mockGamesDb.createGame).not.toHaveBeenCalled();
      });
    });
  });

  describe("joinGame", () => {
    it("joins an existing waiting game", async () => {
      const game = makeGame({ id: "g1", status: "waiting", joinCode: "XYZ789" });
      const existingPlayer = makePlayer({ id: "p1", gameId: "g1" });
      const newPlayer = makePlayer({ id: "p2", gameId: "g1", name: "Bob", seatOrder: 1 });

      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId
        .mockResolvedValueOnce([existingPlayer])
        .mockResolvedValueOnce([existingPlayer, newPlayer]);
      mockPlayersDb.createPlayer.mockResolvedValue(newPlayer);

      const result = await engine.joinGame("XYZ789", "Bob");

      expect(result.player.name).toBe("Bob");
      expect(result.players).toHaveLength(2);
    });

    it("rejects joining a non-existent game", async () => {
      mockGamesDb.getGameByJoinCode.mockResolvedValue(null);
      await expect(engine.joinGame("NOPE", "Bob")).rejects.toThrow("Game not found");
    });

    it("rejects joining a started game", async () => {
      const game = makeGame({ id: "g1", status: "active" });
      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
      await expect(engine.joinGame("ABC123", "Bob")).rejects.toThrow("Game already started");
    });

    it("rejects joining a full game (4 players)", async () => {
      const game = makeGame({ id: "g1", status: "waiting" });
      const players = Array.from({ length: 4 }, (_, i) =>
        makePlayer({ id: `p${i}`, gameId: "g1" })
      );

      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);

      await expect(engine.joinGame("ABC123", "Extra")).rejects.toThrow("Game is full");
    });

    // #437 — the cap is the room's own persisted `maxPlayers`, set (and
    // validated against the registry) at createGame — not a fresh registry
    // lookup by gameType at join time. Builds on #370, which made the cap
    // per-game-type instead of a hardcoded 4; this makes it per-ROOM, since
    // the registry ceiling was never actually the host's choice.
    describe("seat cap is the room's persisted maxPlayers (#437)", () => {
      const seatedGame = (gameType: "wire-game" | "flip", maxPlayers: number, seated: number) => {
        const game = makeGame({ id: "g1", status: "waiting", gameType, maxPlayers });
        const players = Array.from({ length: seated }, (_, i) =>
          makePlayer({ id: `p${i}`, gameId: "g1" })
        );
        mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
        mockPlayersDb.createPlayer.mockResolvedValue(makePlayer({ id: "new", gameId: "g1" }));
        return game;
      };

      // The #370 regression this builds on: a room whose own cap is 5 admits
      // a fifth player.
      it("admits a fifth player to a room capped at 5", async () => {
        seatedGame("flip", 5, 4);
        await expect(engine.joinGame("ABC123", "Erin")).resolves.toBeDefined();
      });

      it("rejects a sixth player to a room capped at 5", async () => {
        seatedGame("flip", 5, 5);
        await expect(engine.joinGame("ABC123", "Frank")).rejects.toThrow("Game is full");
      });

      // A room's own gameType being flip must not matter if ITS cap is 4.
      it("still rejects a fifth player to a room capped at 4", async () => {
        seatedGame("wire-game", 4, 4);
        await expect(engine.joinGame("ABC123", "Erin")).rejects.toThrow("Game is full");
      });

      // The point of #437: the host's chosen count governs even when it is
      // BELOW the game's own registry ceiling — a 5-seat game (Flip) can
      // still be hosted as a 3-player room, and that room fills at 3.
      it("caps at the host's chosen count even when it's below the game's registry ceiling", async () => {
        seatedGame("flip", 3, 3);
        await expect(engine.joinGame("ABC123", "Dana")).rejects.toThrow("Game is full");
      });
    });
  });

  // #438 — the host resizing the room's player count from the lobby.
  describe("updatePlayerCount", () => {
    const setup = (overrides: {
      game?: Partial<ReturnType<typeof makeGame>>;
      players?: ReturnType<typeof makePlayer>[];
    } = {}) => {
      const game = makeGame({
        id: "g1",
        gameType: "wire-game",
        status: "waiting",
        captainId: "host",
        maxPlayers: 2,
        ...overrides.game,
      });
      const players = overrides.players ?? [makePlayer({ id: "host", gameId: "g1", ready: false })];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateMaxPlayers.mockImplementation(async (id, maxPlayers) => ({ ...game, id, maxPlayers }));
      return { game, players };
    };

    it("rejects an unknown game", async () => {
      mockGamesDb.getGameById.mockResolvedValue(null);
      await expect(engine.updatePlayerCount("nope", "host", 3)).rejects.toThrow("Game not found");
    });

    // Non-host enforcement is the actual security gate — the client hiding
    // the control is just the friendly version of this.
    it("rejects a non-host requester", async () => {
      setup();
      await expect(engine.updatePlayerCount("g1", "not-the-host", 3)).rejects.toThrow(
        "Only the host can change the player count",
      );
    });

    it("rejects once the game has left the lobby", async () => {
      setup({ game: { status: "active" } });
      await expect(engine.updatePlayerCount("g1", "host", 3)).rejects.toThrow(
        "Player count can only change in the lobby",
      );
    });

    // "before everyone says they are ready" gives readiness an actual
    // consequence: once every seated player is ready, the count locks.
    it("rejects once every seated player is ready", async () => {
      setup({
        players: [
          makePlayer({ id: "host", gameId: "g1", ready: true }),
          makePlayer({ id: "p2", gameId: "g1", ready: true }),
        ],
      });
      await expect(engine.updatePlayerCount("g1", "host", 4)).rejects.toThrow(
        "Player count is locked once everyone is ready",
      );
    });

    it("allows a change while any seated player is still not ready, even the host", async () => {
      setup({
        players: [
          makePlayer({ id: "host", gameId: "g1", ready: false }),
          makePlayer({ id: "p2", gameId: "g1", ready: true }),
        ],
      });
      const result = await engine.updatePlayerCount("g1", "host", 4);
      expect(result.game.maxPlayers).toBe(4);
    });

    it("rejects a value outside the game's registry bounds", async () => {
      setup(); // wire-game: 3-5 (#435)
      await expect(engine.updatePlayerCount("g1", "host", 6)).rejects.toThrow("Invalid player count");
    });

    it("rejects a non-integer value", async () => {
      setup();
      await expect(engine.updatePlayerCount("g1", "host", 2.5)).rejects.toThrow("Invalid player count");
    });

    // Spades is fixed at 4-4 — no valid value to move to, so any call is
    // refused, matching the issue's "offers no control at all".
    it("rejects any change for a fixed-size game", async () => {
      setup({ game: { gameType: "spades", maxPlayers: 4 } });
      await expect(engine.updatePlayerCount("g1", "host", 4)).rejects.toThrow("Invalid player count");
    });

    // Caroline's ruling: refuse, don't eject.
    it("rejects lowering below current occupancy rather than ejecting anyone", async () => {
      setup({
        game: { gameType: "flip", maxPlayers: 5 },
        players: [
          makePlayer({ id: "host", gameId: "g1", ready: false }),
          makePlayer({ id: "p2", gameId: "g1", ready: false }),
          makePlayer({ id: "p3", gameId: "g1", ready: false }),
          makePlayer({ id: "p4", gameId: "g1", ready: false }),
        ],
      });
      // 3 is within Flip's registry bounds (3-5) but below the 4 already
      // seated — must be refused by the occupancy rule specifically, not
      // the bounds check, so this has to stay a legal registry value.
      await expect(engine.updatePlayerCount("g1", "host", 3)).rejects.toThrow(
        "Cannot lower below the players already in the lobby",
      );
    });

    it("allows lowering to exactly current occupancy", async () => {
      setup({
        game: { gameType: "flip", maxPlayers: 5 },
        players: [
          makePlayer({ id: "host", gameId: "g1", ready: false }),
          makePlayer({ id: "p2", gameId: "g1", ready: false }),
          makePlayer({ id: "p3", gameId: "g1", ready: false }),
          makePlayer({ id: "p4", gameId: "g1", ready: false }),
        ],
      });
      const result = await engine.updatePlayerCount("g1", "host", 4);
      expect(result.game.maxPlayers).toBe(4);
    });

    it("persists the new count via gamesDb.updateMaxPlayers", async () => {
      setup();
      await engine.updatePlayerCount("g1", "host", 3);
      expect(mockGamesDb.updateMaxPlayers).toHaveBeenCalledWith("g1", 3);
    });
  });

  // #329 — validation only. The value itself is never persisted or returned
  // here (message-handler stores/broadcasts it via connection-manager's
  // in-memory map) — this only gates who may send an update and when,
  // same captain/lobby-only shape as updatePlayerCount above.
  describe("assertCanUpdateLobbyConfig", () => {
    it("rejects an unknown game", async () => {
      mockGamesDb.getGameById.mockResolvedValue(null);
      await expect(engine.assertCanUpdateLobbyConfig("nope", "host")).rejects.toThrow("Game not found");
    });

    it("rejects a non-captain requester", async () => {
      mockGamesDb.getGameById.mockResolvedValue(
        makeGame({ id: "g1", status: "waiting", captainId: "host" }),
      );
      await expect(engine.assertCanUpdateLobbyConfig("g1", "not-the-captain")).rejects.toThrow(
        "Only the captain can change the game config",
      );
    });

    it("rejects once the game has left the lobby", async () => {
      mockGamesDb.getGameById.mockResolvedValue(
        makeGame({ id: "g1", status: "active", captainId: "host" }),
      );
      await expect(engine.assertCanUpdateLobbyConfig("g1", "host")).rejects.toThrow(
        "Game config can only change in the lobby",
      );
    });

    it("allows the captain while the room is still in the lobby", async () => {
      mockGamesDb.getGameById.mockResolvedValue(
        makeGame({ id: "g1", status: "waiting", captainId: "host" }),
      );
      await expect(engine.assertCanUpdateLobbyConfig("g1", "host")).resolves.toBeUndefined();
    });
  });

  // #402 — the real lobby's Start for a Flip room. Before this, start_game
  // ran engine.startGame for every game type: a Flip room got 24 wire tiles
  // dealt into it, landed on `setup`, and never had any Flip state created,
  // so the broadcaster had nothing to send and the client sat on the lobby.
  describe("startFlipRoom", () => {
    const flipLobby = (over: { players?: number; ready?: boolean; status?: string } = {}) => {
      const count = over.players ?? 3;
      const game = makeGame({
        id: "g1",
        gameType: "flip",
        status: (over.status ?? "waiting") as "waiting",
        captainId: "p0",
      });
      const players = Array.from({ length: count }, (_, i) =>
        makePlayer({ id: `p${i}`, gameId: "g1", name: `P${i}`, seatOrder: i, ready: over.ready ?? true }),
      );
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateGameStatus.mockResolvedValue({ ...game, status: "active" });
      return { game, players };
    };

    it("creates and persists initial Flip state", async () => {
      flipLobby();

      await engine.startFlipRoom("g1", "p0");

      expect(mockFlipGamesDb.saveFlipGameState).toHaveBeenCalledTimes(1);
      const [gameId, state] = mockFlipGamesDb.saveFlipGameState.mock.calls[0];
      expect(gameId).toBe("g1");
      expect(state).toMatchObject({ phase: "awaiting-round-start", roundNumber: 0 });
      expect((state as { players: unknown[] }).players).toHaveLength(3);
    });

    // The bug's signature: wire-game machinery running on a Flip room.
    it("deals no wire tiles and validates no mission", async () => {
      flipLobby();

      await engine.startFlipRoom("g1", "p0");

      expect(mockWiresDb.createWires).not.toHaveBeenCalled();
    });

    it("sets the room active so the Flip client renders it", async () => {
      flipLobby();

      await engine.startFlipRoom("g1", "p0");

      expect(mockGamesDb.updateGameStatus).toHaveBeenCalledWith("g1", "active");
    });

    it("gives every seat a place in the state, keyed by player id", async () => {
      const { players } = flipLobby({ players: 5 });

      await engine.startFlipRoom("g1", "p0");

      const [, state] = mockFlipGamesDb.saveFlipGameState.mock.calls[0];
      expect((state as { players: { id: string }[] }).players.map((p) => p.id)).toEqual(
        players.map((p) => p.id),
      );
    });

    it("rejects a start from someone who is not the captain", async () => {
      flipLobby();
      await expect(engine.startFlipRoom("g1", "p1")).rejects.toThrow("Only the captain can start the game");
      expect(mockFlipGamesDb.saveFlipGameState).not.toHaveBeenCalled();
    });

    it("rejects a start when a player is not ready", async () => {
      flipLobby({ ready: false });
      await expect(engine.startFlipRoom("g1", "p0")).rejects.toThrow("Not all players are ready");
    });

    it("rejects a start on an already-started room", async () => {
      flipLobby({ status: "active" });
      await expect(engine.startFlipRoom("g1", "p0")).rejects.toThrow("Game already started");
    });

    // Bounds come from the registry, the same source the join gate uses.
    // #436 raised the floor from 2 to 3.
    it("rejects a 2-player lobby, below Flip's minimum of 3", async () => {
      flipLobby({ players: 2 });
      await expect(engine.startFlipRoom("g1", "p0")).rejects.toThrow("Need at least 3 players");
    });

    it.each([3, 4, 5])("accepts a lobby of %i, within Flip's registry range", async (players) => {
      flipLobby({ players });
      await expect(engine.startFlipRoom("g1", "p0")).resolves.toBeDefined();
    });

    it("refuses to start a wire game through the Flip path", async () => {
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "wire-game", captainId: "p0" }));
      await expect(engine.startFlipRoom("g1", "p0")).rejects.toThrow("Not a Flip game");
    });
  });

  describe("startGame", () => {
    it("starts a game with 2 players, dealing wires and setting the captain's turn to kick off placement", async () => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      const players = [
        makePlayer({ id: "p1", gameId: "g1", name: "Alice", seatOrder: 0, ready: true }),
        makePlayer({ id: "p2", gameId: "g1", name: "Bob", seatOrder: 1, ready: true }),
      ];
      const setupGame = { ...game, status: "setup" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateMission.mockResolvedValue(game);
      mockGamesDb.updateDetonator.mockResolvedValue({ ...game, detonatorPosition: 0 });
      mockGamesDb.updateGameStatus.mockResolvedValue(setupGame);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1" });
      mockGamesDb.updateDetonatorMax.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1", detonatorMax: 1 });
      mockWiresDb.createWires.mockImplementation(async (_gid, dealt) =>
        dealt.map(({ value, color, rackPosition }) => makeWire({ gameId: "g1", value, color, rackPosition }))
      );

      const result = await engine.startGame("g1", "p1");

      expect(result.game.status).toBe("setup");
      expect(result.wires).toHaveLength(24);
      expect(result.players).toHaveLength(2);
      expect(result.game.detonatorMax).toBe(1);
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p1");
      expect(result.game.currentTurnPlayerId).toBe("p1");
      // #215 groundwork — mission 1 has no N-of-M groups, so nothing to persist.
      expect(result.candidates).toEqual([]);
    });

    it("persists the computed detonatorMax to the DB, not just the returned object (issue #137)", async () => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      const players = [
        makePlayer({ id: "p1", gameId: "g1", seatOrder: 0, ready: true }),
        makePlayer({ id: "p2", gameId: "g1", seatOrder: 1, ready: true }),
        makePlayer({ id: "p3", gameId: "g1", seatOrder: 2, ready: true }),
        makePlayer({ id: "p4", gameId: "g1", seatOrder: 3, ready: true }),
      ];
      const setupGame = { ...game, status: "setup" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateMission.mockResolvedValue(game);
      mockGamesDb.updateDetonator.mockResolvedValue({ ...game, detonatorPosition: 0 });
      mockGamesDb.updateGameStatus.mockResolvedValue(setupGame);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1" });
      mockGamesDb.updateDetonatorMax.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1", detonatorMax: 3 });
      mockWiresDb.createWires.mockImplementation(async (_gid, dealt) =>
        dealt.map(({ value, color, rackPosition }) => makeWire({ gameId: "g1", value, color, rackPosition }))
      );

      const result = await engine.startGame("g1", "p1");

      // The DB write itself is the assertion that matters here — result.game
      // comes straight from updateDetonatorMax's return, not a JS-side spread,
      // so this proves the value is actually persisted (issue #137), not just
      // computed and handed back in the one-time response.
      expect(mockGamesDb.updateDetonatorMax).toHaveBeenCalledWith("g1", 3);
      expect(result.game.detonatorMax).toBe(3);
    });

    it.each([
      { playerCount: 1, expectedLives: 1, label: "1 player -> max(1, 0) = 1 life" },
      { playerCount: 3, expectedLives: 2, label: "3 players -> 2 lives" },
      { playerCount: 4, expectedLives: 3, label: "4 players -> 3 lives" },
    ])("calculates lives as players - 1, floored at 1 ($label)", async ({ playerCount, expectedLives }) => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      const players = Array.from({ length: playerCount }, (_, i) =>
        makePlayer({ id: `p${i + 1}`, gameId: "g1", seatOrder: i, ready: true }));
      const setupGame = { ...game, status: "setup" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateMission.mockResolvedValue(game);
      mockGamesDb.updateDetonator.mockResolvedValue({ ...game, detonatorPosition: 0 });
      mockGamesDb.updateGameStatus.mockResolvedValue(setupGame);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1" });
      mockGamesDb.updateDetonatorMax.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1", detonatorMax: expectedLives });
      mockWiresDb.createWires.mockImplementation(async (_gid, dealt) =>
        dealt.map(({ value, color, rackPosition }) => makeWire({ gameId: "g1", value, color, rackPosition }))
      );

      const result = await engine.startGame("g1", "p1");

      expect(mockGamesDb.updateDetonatorMax).toHaveBeenCalledWith("g1", expectedLives);
      expect(result.game.detonatorMax).toBe(expectedLives);
    });

    it("rejects if not the captain", async () => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([
        makePlayer({ id: "p1" }),
        makePlayer({ id: "p2" }),
      ]);

      await expect(engine.startGame("g1", "p2")).rejects.toThrow(
        "Only the captain can start the game"
      );
    });

    it("rejects if not every player has readied up in the lobby", async () => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([
        makePlayer({ id: "p1", ready: true }),
        makePlayer({ id: "p2", ready: false }),
      ]);

      await expect(engine.startGame("g1", "p1")).rejects.toThrow("Not all players are ready");
      expect(mockGamesDb.updateMission).not.toHaveBeenCalled();
    });

    it("allows solo start once the lone captain has readied up (1 player, lives = max(1, 1-1) = 1)", async () => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      const players = [makePlayer({ id: "p1", gameId: "g1", name: "Alice", seatOrder: 0, ready: true })];
      const setupGame = { ...game, status: "setup" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateMission.mockResolvedValue(game);
      mockGamesDb.updateDetonator.mockResolvedValue({ ...game, detonatorPosition: 0 });
      mockGamesDb.updateGameStatus.mockResolvedValue(setupGame);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1" });
      mockGamesDb.updateDetonatorMax.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1", detonatorMax: 1 });
      mockWiresDb.createWires.mockImplementation(async (_gid, dealt) =>
        dealt.map(({ value, color, rackPosition }) => makeWire({ gameId: "g1", value, color, rackPosition }))
      );

      const result = await engine.startGame("g1", "p1");

      expect(result.game.status).toBe("setup");
      expect(result.players).toHaveLength(1);
    });

    it("rejects if game already started", async () => {
      const game = makeGame({ id: "g1", status: "active", captainId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.startGame("g1", "p1")).rejects.toThrow("Game already started");
    });

    describe("#179 mission-unlock enforcement", () => {
      function setUpReady() {
        const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
        const players = [makePlayer({ id: "p1", gameId: "g1", seatOrder: 0, ready: true })];
        mockGamesDb.getGameById.mockResolvedValue(game);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
        mockPlayersDb.getPlayerProfileId.mockResolvedValue("prof-1");
      }

      it("rejects a locked mission for a fresh profile with no outcomes", async () => {
        setUpReady();
        mockOutcomesDb.getMissionOutcomesByProfileId.mockResolvedValue([]);

        await expect(engine.startGame("g1", "p1", 2)).rejects.toThrow("Mission is locked");
        expect(mockGamesDb.updateMission).not.toHaveBeenCalled();
      });

      it("allows mission 2 once mission 1 has been won", async () => {
        setUpReady();
        mockOutcomesDb.getMissionOutcomesByProfileId.mockResolvedValue([
          { profileId: "prof-1", mission: 1, outcome: "won", updatedAt: "2026-07-24T00:00:00Z" },
        ]);
        const setupGame = { id: "g1", status: "setup" as const, captainId: "p1", mission: 2 } as ReturnType<typeof makeGame>;
        mockGamesDb.updateMission.mockResolvedValue(setupGame);
        mockGamesDb.updateDetonator.mockResolvedValue(setupGame);
        mockGamesDb.updateGameStatus.mockResolvedValue(setupGame);
        mockGamesDb.updateCurrentTurn.mockResolvedValue(setupGame);
        mockGamesDb.updateDetonatorMax.mockResolvedValue(setupGame);
        mockWiresDb.createWires.mockImplementation(async (_gid, dealt) =>
          dealt.map(({ value, color, rackPosition }) => makeWire({ gameId: "g1", value, color, rackPosition }))
        );

        const result = await engine.startGame("g1", "p1", 2);

        expect(result.game.mission).toBe(2);
      });

      it("does not unlock mission 2 from a loss", async () => {
        setUpReady();
        mockOutcomesDb.getMissionOutcomesByProfileId.mockResolvedValue([
          { profileId: "prof-1", mission: 1, outcome: "lost", updatedAt: "2026-07-24T00:00:00Z" },
        ]);

        await expect(engine.startGame("g1", "p1", 2)).rejects.toThrow("Mission is locked");
      });

      it("skips the unlock check when ENABLE_DEV_SEED is true", async () => {
        setUpReady();
        process.env.ENABLE_DEV_SEED = "true";
        const setupGame = { id: "g1", status: "setup" as const, captainId: "p1", mission: 8 } as ReturnType<typeof makeGame>;
        mockGamesDb.updateMission.mockResolvedValue(setupGame);
        mockGamesDb.updateDetonator.mockResolvedValue(setupGame);
        mockGamesDb.updateGameStatus.mockResolvedValue(setupGame);
        mockGamesDb.updateCurrentTurn.mockResolvedValue(setupGame);
        mockGamesDb.updateDetonatorMax.mockResolvedValue(setupGame);
        mockWiresDb.createWires.mockImplementation(async (_gid, dealt) =>
          dealt.map(({ value, color, rackPosition }) => makeWire({ gameId: "g1", value, color, rackPosition }))
        );

        const result = await engine.startGame("g1", "p1", 8);

        expect(result.game.mission).toBe(8);
        expect(mockOutcomesDb.getMissionOutcomesByProfileId).not.toHaveBeenCalled();
      });

      it("still enforces the unlock check when ENABLE_DEV_SEED is true but NODE_ENV is production", async () => {
        setUpReady();
        process.env.ENABLE_DEV_SEED = "true";
        const originalNodeEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";
        mockOutcomesDb.getMissionOutcomesByProfileId.mockResolvedValue([]);

        await expect(engine.startGame("g1", "p1", 2)).rejects.toThrow("Mission is locked");

        process.env.NODE_ENV = originalNodeEnv;
      });
    });
  });

  describe("executeNextMission", () => {
    function setUp(status: "won" | "lost") {
      const game = makeGame({ id: "g1", status, captainId: "p1", mission: 1, joinCode: "ABC123" });
      const players = [
        makePlayer({ id: "p1", gameId: "g1", name: "Alice", seatOrder: 0 }),
        makePlayer({ id: "p2", gameId: "g1", name: "Bob", seatOrder: 1 }),
      ];
      const setupGame = { ...game, status: "setup" as const, mission: 2 };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateMission.mockResolvedValue({ ...game, mission: 2 });
      mockGamesDb.updateDetonator.mockResolvedValue({ ...game, detonatorPosition: 0 });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(game);
      mockGamesDb.updateGameStatus.mockResolvedValue(setupGame);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1" });
      mockGamesDb.updateDetonatorMax.mockResolvedValue({ ...setupGame, currentTurnPlayerId: "p1", detonatorMax: 1 });
      mockWiresDb.createWires.mockImplementation(async (_gid, dealt) =>
        dealt.map(({ value, color, rackPosition }) => makeWire({ gameId: "g1", value, color, rackPosition }))
      );
      return { game, players };
    }

    it("reuses the same game row (same id/joinCode) to start the next mission after a win", async () => {
      setUp("won");

      const result = await engine.executeNextMission("g1", "p1", 2);

      expect(result.game.status).toBe("setup");
      expect(result.game.mission).toBe(2);
      expect(result.wires).toHaveLength(24);
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p1");
    });

    it("reuses the same game row to retry/pick a mission after a loss", async () => {
      setUp("lost");

      const result = await engine.executeNextMission("g1", "p1", 1);

      expect(result.game.status).toBe("setup");
      expect(mockGamesDb.getGameById).toHaveBeenCalledWith("g1");
    });

    it("clears the prior mission's turns, wires, and validation tokens before dealing new wires — in FK-safe order", async () => {
      setUp("won");
      const calls: string[] = [];
      mockTurnsDb.deleteByGameId.mockImplementation(async () => { calls.push("turns"); });
      mockWiresDb.deleteByGameId.mockImplementation(async () => { calls.push("wires"); });
      mockTokensDb.deleteValidationTokensByGameId.mockImplementation(async () => { calls.push("validationTokens"); });

      await engine.executeNextMission("g1", "p1", 2);

      expect(calls).toEqual(["turns", "wires", "validationTokens"]);
    });

    it("resets double-detector usage for every seated player", async () => {
      setUp("won");

      await engine.executeNextMission("g1", "p1", 2);

      expect(mockPlayersDb.resetDoubleDetectorForGame).toHaveBeenCalledWith("g1");
    });

    it("rejects on a game that is still active (won/lost precondition, per heron's note: nothing destructive runs on an active game)", async () => {
      const game = makeGame({ id: "g1", status: "active", captainId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeNextMission("g1", "p1", 2)).rejects.toThrow(
        "Game is not in a won or lost state"
      );
      expect(mockTurnsDb.deleteByGameId).not.toHaveBeenCalled();
      expect(mockWiresDb.deleteByGameId).not.toHaveBeenCalled();
    });

    it("rejects a non-captain requester", async () => {
      const game = makeGame({ id: "g1", status: "won", captainId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeNextMission("g1", "p2", 2)).rejects.toThrow(
        "Only the captain can start the next mission"
      );
      expect(mockTurnsDb.deleteByGameId).not.toHaveBeenCalled();
    });

    it("rejects an invalid mission number before any delete runs", async () => {
      const game = makeGame({ id: "g1", status: "lost", captainId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeNextMission("g1", "p1", 99)).rejects.toThrow("Invalid mission");
      expect(mockTurnsDb.deleteByGameId).not.toHaveBeenCalled();
    });

    describe("#179 mission-unlock enforcement", () => {
      it("rejects picking a locked mission for the next mission", async () => {
        setUp("won");
        mockPlayersDb.getPlayerProfileId.mockResolvedValue("prof-1");
        mockOutcomesDb.getMissionOutcomesByProfileId.mockResolvedValue([]);

        await expect(engine.executeNextMission("g1", "p1", 3)).rejects.toThrow("Mission is locked");
        expect(mockTurnsDb.deleteByGameId).not.toHaveBeenCalled();
      });

      it("allows an unlocked next mission", async () => {
        setUp("won");
        mockPlayersDb.getPlayerProfileId.mockResolvedValue("prof-1");
        mockOutcomesDb.getMissionOutcomesByProfileId.mockResolvedValue([
          { profileId: "prof-1", mission: 1, outcome: "won", updatedAt: "2026-07-24T00:00:00Z" },
        ]);

        const result = await engine.executeNextMission("g1", "p1", 2);

        expect(result.game.mission).toBe(2);
      });

      it("skips the unlock check when ENABLE_DEV_SEED is true", async () => {
        setUp("won");
        process.env.ENABLE_DEV_SEED = "true";
        mockPlayersDb.getPlayerProfileId.mockResolvedValue("prof-1");

        const result = await engine.executeNextMission("g1", "p1", 8);

        expect(result.game).toBeDefined();
        expect(mockOutcomesDb.getMissionOutcomesByProfileId).not.toHaveBeenCalled();
      });
    });
  });

  describe("completeSetup", () => {
    it("transitions from setup to active with captain as first turn", async () => {
      const game = makeGame({ id: "g1", status: "setup", captainId: "p1" });
      const players = [
        makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 }),
        makePlayer({ id: "p2", gameId: "g1", seatOrder: 1 }),
      ];
      const activeGame = { ...game, status: "active" as const, currentTurnPlayerId: "p1" };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p1" });
      mockGamesDb.updateGameStatus.mockResolvedValue(activeGame);

      const result = await engine.completeSetup("g1");

      expect(result.status).toBe("active");
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p1");
    });

    it("rejects if game is not in setup phase", async () => {
      const game = makeGame({ id: "g1", status: "active" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.completeSetup("g1")).rejects.toThrow("Game is not in setup phase");
    });
  });

  describe("executePlaceInfoToken", () => {
    function setUpTurnOrder(currentTurnPlayerId: string, players: ReturnType<typeof makePlayer>[]) {
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      return { currentTurnPlayerId };
    }

    it("places an info token on own wire, not the last player, so it just advances the turn", async () => {
      const players = [
        makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 }),
        makePlayer({ id: "p2", gameId: "g1", seatOrder: 1 }),
      ];
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p1", value: "3", status: "hidden" });
      const otherWire = makeWire({ id: "w2", gameId: "g1", playerId: "p2", value: "5", status: "hidden" });
      const token = { id: "t1", gameId: "g1", wireId: "w1", value: "3", placedAt: "" };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockWiresDb.getWiresByGameId.mockResolvedValue([wire, otherWire]);
      mockTokensDb.getInfoTokensByGameId.mockResolvedValue([]);
      mockTokensDb.createInfoToken.mockResolvedValue(token);
      setUpTurnOrder("p1", players);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.executePlaceInfoToken("g1", "p1", "w1");

      expect(result.infoToken).toEqual(token);
      expect(mockTokensDb.createInfoToken).toHaveBeenCalledWith("g1", "w1", "3");
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p2");
      expect(mockGamesDb.updateGameStatus).not.toHaveBeenCalled();
    });

    it("activates the game and continues the turn rotation once the last player places", async () => {
      const players = [
        makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 }),
        makePlayer({ id: "p2", gameId: "g1", seatOrder: 1 }),
      ];
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p2" });
      const wireP1 = makeWire({ id: "w1", gameId: "g1", playerId: "p1", value: "3", status: "hidden" });
      const wireP2 = makeWire({ id: "w2", gameId: "g1", playerId: "p2", value: "5", status: "hidden" });
      const existingToken = { id: "t1", gameId: "g1", wireId: "w1", value: "3", placedAt: "" };
      const newToken = { id: "t2", gameId: "g1", wireId: "w2", value: "5", placedAt: "" };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wireP2);
      mockWiresDb.getWiresByGameId.mockResolvedValue([wireP1, wireP2]);
      mockTokensDb.getInfoTokensByGameId.mockResolvedValue([existingToken]);
      mockTokensDb.createInfoToken.mockResolvedValue(newToken);
      setUpTurnOrder("p2", players);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p1" });
      mockGamesDb.updateGameStatus.mockResolvedValue({ ...game, status: "active", currentTurnPlayerId: "p1" });

      const result = await engine.executePlaceInfoToken("g1", "p2", "w2");

      expect(result.infoToken).toEqual(newToken);
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p1");
      expect(mockGamesDb.updateGameStatus).toHaveBeenCalledWith("g1", "active");
    });

    it("rejects if it isn't the caller's turn", async () => {
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p2" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow("Not your turn");
    });

    it("rejects if player has already placed an info token", async () => {
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p1", value: "3", status: "hidden" });
      const existing = { id: "t1", gameId: "g1", wireId: "w1", value: "3", placedAt: "" };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockWiresDb.getWiresByGameId.mockResolvedValue([wire]);
      mockTokensDb.getInfoTokensByGameId.mockResolvedValue([existing]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([makePlayer({ id: "p1" })]);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow("Info token already placed");
    });

    it("rejects if game is not in setup phase", async () => {
      const game = makeGame({ id: "g1", status: "active" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow("Game is not in setup phase");
    });

    it("rejects if wire belongs to another player", async () => {
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", value: "3", status: "hidden" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow("Can only place info token on your own wire");
    });

    it("rejects if game does not exist", async () => {
      mockGamesDb.getGameById.mockResolvedValue(null);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow("Game not found");
    });

    it("rejects if wire does not exist", async () => {
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(null);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow("Wire not found");
    });

    it("rejects if wire belongs to a different game", async () => {
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g2", playerId: "p1", value: "3", status: "hidden" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow("Wire does not belong to this game");
    });

    it("rejects if wire is already cut or revealed", async () => {
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p1", value: "3", status: "cut" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow("Wire already cut or revealed");
    });

    it("rejects placing an opening info token on a non-blue wire (#191)", async () => {
      const game = makeGame({ id: "g1", status: "setup", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p1", value: "3", color: "red", status: "hidden" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executePlaceInfoToken("g1", "p1", "w1")).rejects.toThrow(
        "Opening info token must be placed on a blue wire"
      );
      expect(mockTokensDb.createInfoToken).not.toHaveBeenCalled();
    });
  });

  describe("executeSoloCut", () => {
    it("succeeds when player holds all 4 wires of that number (never split)", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", detonatorMax: 4 });
      const wires = [1, 2, 3, 4].map(n => makeWire({ id: `w${n}`, playerId: "p1", value: "3", status: "hidden" }));
      const turn = makeTurn({ id: "t1" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByValueAndGame.mockResolvedValue(wires);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockWiresDb.updateWireStatus.mockImplementation(async (id) =>
        makeWire({ id, status: "cut" })
      );
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue(wires.map(w => ({ ...w, status: "cut" as const })));
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.executeSoloCut("g1", "p1", "3");

      expect(result.turn.result).toBe("success");
      expect(result.updatedWires).toHaveLength(4);
    });

    it("succeeds when player holds the last 2 remaining after 2 were already cut", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", detonatorMax: 4 });
      const cutWires = [1, 2].map(n => makeWire({ id: `w${n}`, playerId: "p2", value: "3", status: "cut" }));
      const heldWires = [3, 4].map(n => makeWire({ id: `w${n}`, playerId: "p1", value: "3", status: "hidden" }));
      const turn = makeTurn({ id: "t1" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByValueAndGame.mockResolvedValue([...cutWires, ...heldWires]);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockWiresDb.updateWireStatus.mockImplementation(async (id) =>
        makeWire({ id, status: "cut" })
      );
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue([
        ...cutWires, ...heldWires.map(w => ({ ...w, status: "cut" as const })),
      ]);
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.executeSoloCut("g1", "p1", "3");

      expect(result.turn.result).toBe("success");
      expect(result.updatedWires).toHaveLength(2);
    });

    it("rejects when the player holds some but not all remaining uncut wires of that number", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", detonatorMax: 4 });
      const wires = [
        makeWire({ id: "w1", playerId: "p1", value: "3", status: "hidden" }),
        makeWire({ id: "w2", playerId: "p2", value: "3", status: "hidden" }),
      ];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByValueAndGame.mockResolvedValue(wires);

      await expect(engine.executeSoloCut("g1", "p1", "3")).rejects.toThrow(
        "You must hold all remaining uncut wires of that number to solo cut it"
      );
      expect(mockTurnsDb.createTurn).not.toHaveBeenCalled();
      expect(mockGamesDb.updateDetonator).not.toHaveBeenCalled();
      expect(mockWiresDb.updateWireStatus).not.toHaveBeenCalled();
    });

    it("rejects when the player holds zero of the remaining uncut wires of that number", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", detonatorMax: 4 });
      const wires = [makeWire({ id: "w1", playerId: "p2", value: "5", status: "hidden" })];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByValueAndGame.mockResolvedValue(wires);

      await expect(engine.executeSoloCut("g1", "p1", "5")).rejects.toThrow(
        "You must hold all remaining uncut wires of that number to solo cut it"
      );
      expect(mockTurnsDb.createTurn).not.toHaveBeenCalled();
      expect(mockGamesDb.updateDetonator).not.toHaveBeenCalled();
    });

    it("rejects when every wire of that number is already cut (nothing left to solo cut)", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", detonatorMax: 4 });
      const wires = [1, 2, 3, 4].map(n => makeWire({ id: `w${n}`, playerId: "p1", value: "3", status: "cut" }));
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByValueAndGame.mockResolvedValue(wires);

      await expect(engine.executeSoloCut("g1", "p1", "3")).rejects.toThrow(
        "You must hold all remaining uncut wires of that number to solo cut it"
      );
      expect(mockTurnsDb.createTurn).not.toHaveBeenCalled();
    });

    it("wins the game when the successful cut clears the last hidden wire", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", detonatorMax: 4 });
      const wire1 = makeWire({ id: "w1", playerId: "p1", value: "3", color: "blue", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const wonGame = { ...game, status: "won" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByValueAndGame.mockResolvedValue([wire1]);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockWiresDb.updateWireStatus.mockResolvedValue({ ...wire1, status: "cut" });
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue([makeWire({ status: "cut" })]);
      // All wires cut -> checkWinCondition returns true
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "cut" })]);
      mockGamesDb.updateGameStatus.mockResolvedValue(wonGame);

      const result = await engine.executeSoloCut("g1", "p1", "3");

      expect(mockGamesDb.updateGameStatus).toHaveBeenCalledWith("g1", "won");
      expect(result.game.status).toBe("won");
      expect(mockGamesDb.updateCurrentTurn).not.toHaveBeenCalled();
    });

    // #190 Phase B: yellow solo-cut is color-scoped (any values, not a
    // specific number — yellow has no in-play numeric identity), reusing
    // the 'YELLOW' sentinel already used for the dual-cut wrong-guess
    // indicator. Legality mirrors #150 exactly: holds ALL remaining hidden
    // yellow wires in the game, or it's illegal.
    it("yellow solo-cut ('YELLOW' sentinel) succeeds when player holds all remaining hidden yellow wires", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", detonatorMax: 4 });
      const yellowWires = [
        makeWire({ id: "w1", playerId: "p1", color: "yellow", value: "2.1", status: "hidden" }),
        makeWire({ id: "w2", playerId: "p1", color: "yellow", value: "5.1", status: "hidden" }),
      ];
      const turn = makeTurn({ id: "t1" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByColorAndGame.mockResolvedValue(yellowWires);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockWiresDb.updateWireStatus.mockImplementation(async (id) => makeWire({ id, status: "cut" }));
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.executeSoloCut("g1", "p1", "YELLOW");

      expect(mockWiresDb.getWiresByColorAndGame).toHaveBeenCalledWith("g1", "yellow");
      expect(result.turn.result).toBe("success");
      expect(result.updatedWires).toHaveLength(2);
      // Distinct values validated individually, not grouped under the sentinel.
      expect(mockWiresDb.getWiresByValueColorAndGame).toHaveBeenCalledWith("g1", "2.1", "yellow");
      expect(mockWiresDb.getWiresByValueColorAndGame).toHaveBeenCalledWith("g1", "5.1", "yellow");
    });

    it("yellow solo-cut rejects when the player doesn't hold all remaining hidden yellow wires", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", detonatorMax: 4 });
      const yellowWires = [
        makeWire({ id: "w1", playerId: "p1", color: "yellow", value: "2.1", status: "hidden" }),
        makeWire({ id: "w2", playerId: "p2", color: "yellow", value: "5.1", status: "hidden" }),
      ];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByColorAndGame.mockResolvedValue(yellowWires);

      await expect(engine.executeSoloCut("g1", "p1", "YELLOW")).rejects.toThrow(
        "You must hold all remaining yellow wires to solo cut them"
      );
      expect(mockTurnsDb.createTurn).not.toHaveBeenCalled();
      expect(mockWiresDb.updateWireStatus).not.toHaveBeenCalled();
    });
  });

  describe("mission outcome recording (#170)", () => {
    // Negative-path test per the #decisions 2026-07-24 policy and the #170
    // amendment (dingo 03:23, heron 03:39): a dev-seeded win/loss must write
    // ZERO outcome rows, even when seated profiles exist — dev-seeded games
    // are not real play and would pollute the home-screen indicators.
    it("records nothing on a dev-seeded win, even with seated profiles", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", mission: 3, detonatorMax: 4 });
      const wire1 = makeWire({ id: "w1", playerId: "p1", value: "3", color: "blue", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const wonGame = { ...game, status: "won" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByValueAndGame.mockResolvedValue([wire1]);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockWiresDb.updateWireStatus.mockResolvedValue({ ...wire1, status: "cut" });
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue([makeWire({ status: "cut" })]);
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "cut" })]);
      mockGamesDb.updateGameStatus.mockResolvedValue(wonGame);
      mockGamesDb.getGameCreatedVia.mockResolvedValue("dev_seed");
      mockPlayersDb.getPlayerProfileIdsByGameId.mockResolvedValue(["prof-1", "prof-2", "prof-3"]);

      await engine.executeSoloCut("g1", "p1", "3");

      expect(mockGamesDb.getGameCreatedVia).toHaveBeenCalledWith("g1");
      expect(mockPlayersDb.getPlayerProfileIdsByGameId).not.toHaveBeenCalled();
      expect(mockOutcomesDb.upsertMissionOutcome).not.toHaveBeenCalled();
    });

    it("records 'won' for every seated profile when a solo cut wins the game", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", mission: 3, detonatorMax: 4 });
      const wire1 = makeWire({ id: "w1", playerId: "p1", value: "3", color: "blue", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const wonGame = { ...game, status: "won" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWiresByValueAndGame.mockResolvedValue([wire1]);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockWiresDb.updateWireStatus.mockResolvedValue({ ...wire1, status: "cut" });
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue([makeWire({ status: "cut" })]);
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "cut" })]);
      mockGamesDb.updateGameStatus.mockResolvedValue(wonGame);
      mockPlayersDb.getPlayerProfileIdsByGameId.mockResolvedValue(["prof-1", "prof-2", "prof-3"]);

      await engine.executeSoloCut("g1", "p1", "3");

      expect(mockPlayersDb.getPlayerProfileIdsByGameId).toHaveBeenCalledWith("g1");
      expect(mockOutcomesDb.upsertMissionOutcome).toHaveBeenCalledTimes(3);
      expect(mockOutcomesDb.upsertMissionOutcome).toHaveBeenCalledWith("prof-1", 3, "won");
      expect(mockOutcomesDb.upsertMissionOutcome).toHaveBeenCalledWith("prof-2", 3, "won");
      expect(mockOutcomesDb.upsertMissionOutcome).toHaveBeenCalledWith("prof-3", 3, "won");
    });

    it("records 'lost' for every seated profile on a red-wire game over", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1", mission: 2,
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "1",
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "red", value: "1", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const lostGame = { ...game, status: "lost" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(game);
      mockGamesDb.updateGameStatus.mockResolvedValue(lostGame);
      mockPlayersDb.getPlayerProfileIdsByGameId.mockResolvedValue(["prof-1", "prof-2"]);

      await engine.executeRespondDualCut("g1", "p2", false);

      expect(mockOutcomesDb.upsertMissionOutcome).toHaveBeenCalledTimes(2);
      expect(mockOutcomesDb.upsertMissionOutcome).toHaveBeenCalledWith("prof-1", 2, "lost");
      expect(mockOutcomesDb.upsertMissionOutcome).toHaveBeenCalledWith("prof-2", 2, "lost");
    });

    it("records nothing when no seated player has a profile", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1", mission: 1,
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "1",
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "red", value: "1", status: "hidden" });
      const turn = makeTurn({ id: "t1" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(game);
      mockGamesDb.updateGameStatus.mockResolvedValue({ ...game, status: "lost" as const });
      mockPlayersDb.getPlayerProfileIdsByGameId.mockResolvedValue([]);

      await engine.executeRespondDualCut("g1", "p2", false);

      expect(mockOutcomesDb.upsertMissionOutcome).not.toHaveBeenCalled();
    });

    it("records 'lost' when the detonator reaches max on a wrong guess", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1", mission: 4,
        detonatorPosition: 2, detonatorMax: 3,
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "blue", value: "3", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const detonatedGame = { ...game, detonatorPosition: 3 };
      const lostGame = { ...detonatedGame, status: "lost" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockTokensDb.createInfoToken.mockResolvedValue({ id: "t-info", gameId: "g1", wireId: "w1", value: "3", placedAt: "2026-01-01T00:00:00Z" });
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(game);
      mockGamesDb.updateDetonator.mockResolvedValue(detonatedGame);
      mockGamesDb.updateGameStatus.mockResolvedValue(lostGame);
      mockPlayersDb.getPlayerProfileIdsByGameId.mockResolvedValue(["prof-1"]);

      const result = await engine.executeRespondDualCut("g1", "p2", false);

      expect(result.phase).toBe("game_over");
      expect(mockOutcomesDb.upsertMissionOutcome).toHaveBeenCalledWith("prof-1", 4, "lost");
    });
  });

  describe("advanceTurn", () => {
    it("rotates to the next seat when they have hidden wires left", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const players = [
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
      ];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ playerId: "p2", status: "hidden" }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.advanceTurn("g1");

      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p2");
      expect(result.currentTurnPlayerId).toBe("p2");
    });

    it("skips a single fully-cut player and lands on the next one with hidden wires", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const players = [
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
        makePlayer({ id: "p3", seatOrder: 2 }),
      ];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      // p2 is fully cut, p3 still has a hidden wire
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ playerId: "p2", status: "cut" }),
        makeWire({ playerId: "p3", status: "hidden" }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p3" });

      const result = await engine.advanceTurn("g1");

      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p3");
      expect(result.currentTurnPlayerId).toBe("p3");
    });

    it("skips multiple consecutive fully-cut players", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const players = [
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
        makePlayer({ id: "p3", seatOrder: 2 }),
        makePlayer({ id: "p4", seatOrder: 3 }),
      ];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      // p2 and p3 fully cut, p4 still has a hidden wire
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ playerId: "p2", status: "cut" }),
        makeWire({ playerId: "p3", status: "cut" }),
        makeWire({ playerId: "p4", status: "hidden" }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p4" });

      const result = await engine.advanceTurn("g1");

      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p4");
      expect(result.currentTurnPlayerId).toBe("p4");
    });

    it("near-win: skips every fully-cut player and lands on the one remaining player with wires", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const players = [
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
        makePlayer({ id: "p3", seatOrder: 2 }),
        makePlayer({ id: "p4", seatOrder: 3 }),
      ];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      // p1 (current) still has wires but isn't a rotation candidate; p2-p4 fully
      // cut except p1 itself wraps back around — only p1 has hidden wires left.
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ playerId: "p1", status: "hidden" }),
        makeWire({ playerId: "p2", status: "cut" }),
        makeWire({ playerId: "p3", status: "cut" }),
        makeWire({ playerId: "p4", status: "cut" }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p1" });

      const result = await engine.advanceTurn("g1");

      // Wraps all the way back around to the only player left with hidden wires
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p1");
      expect(result.currentTurnPlayerId).toBe("p1");
    });

    // #190 Phase B negative path: if the next candidate's ENTIRE remaining
    // hidden hand is red (any numbers), it auto-reveals at turn-start
    // instead of forcing a losing action — no loss, no cut, turn advances
    // past them (same evaluation point as #152's auto-skip).
    it("auto-reveals a candidate's all-red hand at turn-start — no loss, no cut, turn advances past them", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const players = [
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
        makePlayer({ id: "p3", seatOrder: 2 }),
      ];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      // p2's only remaining hidden wires are both red; p3 has a normal hand.
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ playerId: "p2", color: "red", value: "1.5", status: "hidden" }),
        makeWire({ playerId: "p2", color: "red", value: "4.5", status: "hidden" }),
        makeWire({ playerId: "p3", color: "blue", value: "3", status: "hidden" }),
      ]);
      mockWiresDb.revealRedWiresForPlayer.mockResolvedValue([]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p3" });

      const result = await engine.advanceTurn("g1");

      expect(mockWiresDb.revealRedWiresForPlayer).toHaveBeenCalledWith("g1", "p2");
      expect(mockGamesDb.updateDetonator).not.toHaveBeenCalled();
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p3");
      expect(result.currentTurnPlayerId).toBe("p3");
    });

    it("does NOT auto-reveal a mixed hand (red + non-red) — normal turn proceeds", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const players = [
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
      ];
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ playerId: "p2", color: "red", value: "1.5", status: "hidden" }),
        makeWire({ playerId: "p2", color: "blue", value: "3", status: "hidden" }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.advanceTurn("g1");

      expect(mockWiresDb.revealRedWiresForPlayer).not.toHaveBeenCalled();
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", "p2");
      expect(result.currentTurnPlayerId).toBe("p2");
    });
  });

  describe("executeDoubleDetector", () => {
    it("succeeds when both wires have the same value", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const player = makePlayer({ id: "p1", doubleDetectorUsed: false });
      const wire1 = makeWire({ id: "w1", playerId: "p1", value: "3", status: "hidden" });
      const wire2 = makeWire({ id: "w2", playerId: "p1", value: "3", status: "hidden" });
      const turn = makeTurn({ id: "t1" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(player);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(wire1)
        .mockResolvedValueOnce(wire2);
      mockPlayersDb.markDoubleDetectorUsed.mockResolvedValue({ ...player, doubleDetectorUsed: true });
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.executeDoubleDetector("g1", "p1", "w1", "w2");

      expect(result.turn.result).toBe("success");
      expect(result.updatedWires).toEqual([]);
    });

    it("fails when wires have different values", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const player = makePlayer({ id: "p1", doubleDetectorUsed: false });
      const wire1 = makeWire({ id: "w1", playerId: "p1", value: "3", status: "hidden" });
      const wire2 = makeWire({ id: "w2", playerId: "p1", value: "5", status: "hidden" });
      const turn = makeTurn({ id: "t1" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(player);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(wire1)
        .mockResolvedValueOnce(wire2);
      mockPlayersDb.markDoubleDetectorUsed.mockResolvedValue({ ...player, doubleDetectorUsed: true });
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.executeDoubleDetector("g1", "p1", "w1", "w2");

      expect(result.turn.result).toBe("fail");
    });

    it("rejects if already used", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const player = makePlayer({ id: "p1", doubleDetectorUsed: true });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(player);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(makeWire({ id: "w1", playerId: "p1" }))
        .mockResolvedValueOnce(makeWire({ id: "w2", playerId: "p1" }));

      await expect(
        engine.executeDoubleDetector("g1", "p1", "w1", "w2")
      ).rejects.toThrow("Double detector already used");
    });

    it("rejects targeting other player's wires", async () => {
      // Reset mocks explicitly to avoid leaking from previous tests
      mockGamesDb.getGameById.mockReset();
      mockPlayersDb.getPlayerById.mockReset();
      mockWiresDb.getWireById.mockReset();
      mockPlayersDb.markDoubleDetectorUsed.mockReset();

      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const player = makePlayer({ id: "p1", doubleDetectorUsed: false });
      const wire1 = makeWire({ id: "w1", playerId: "p2", gameId: "g1", status: "hidden" });
      const wire2 = makeWire({ id: "w2", playerId: "p1", gameId: "g1", status: "hidden" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(player);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(wire1)
        .mockResolvedValueOnce(wire2);

      await expect(
        engine.executeDoubleDetector("g1", "p1", "w1", "w2")
      ).rejects.toThrow("Double detector can only target your own wires");
    });

    it("rejects if the player is not found", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(null);

      await expect(
        engine.executeDoubleDetector("g1", "p1", "w1", "w2")
      ).rejects.toThrow("Player not found");
    });

    it("rejects if either wire does not exist", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const player = makePlayer({ id: "p1", doubleDetectorUsed: false });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(player);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(makeWire({ id: "w1", playerId: "p1" }))
        .mockResolvedValueOnce(null);

      await expect(
        engine.executeDoubleDetector("g1", "p1", "w1", "w2")
      ).rejects.toThrow("Wire not found");
    });

    it("rejects if either wire is not hidden", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const player = makePlayer({ id: "p1", doubleDetectorUsed: false });
      const wire1 = makeWire({ id: "w1", playerId: "p1", status: "cut" });
      const wire2 = makeWire({ id: "w2", playerId: "p1", status: "hidden" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(player);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(wire1)
        .mockResolvedValueOnce(wire2);

      await expect(
        engine.executeDoubleDetector("g1", "p1", "w1", "w2")
      ).rejects.toThrow("Target wires must be hidden");
    });
  });

  describe("executeRevealReds", () => {
    it("reveals all hidden red wires in a mission 5 game", async () => {
      const game = makeGame({ id: "g1", mission: 5, status: "active", currentTurnPlayerId: "p1" });
      const redWire1 = makeWire({ id: "rw1", gameId: "g1", playerId: "p1", color: "red", value: "1", status: "hidden" });
      const redWire2 = makeWire({ id: "rw2", gameId: "g1", playerId: "p2", color: "red", value: "1", status: "hidden" });
      const turn = makeTurn({ id: "t1", actionType: "reveal_reds" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockWiresDb.revealRedWires.mockResolvedValue([
        { ...redWire1, status: "revealed" as const },
        { ...redWire2, status: "revealed" as const },
      ]);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([
        makePlayer({ id: "p1", seatOrder: 0 }),
        makePlayer({ id: "p2", seatOrder: 1 }),
      ]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...game, currentTurnPlayerId: "p2" });

      const result = await engine.executeRevealReds("g1", "p1");

      expect(result.turn.result).toBe("success");
      expect(result.updatedWires).toHaveLength(2);
      expect(result.updatedWires.every(w => w.status === "revealed")).toBe(true);
      expect(mockWiresDb.revealRedWires).toHaveBeenCalledWith("g1");
    });

    it("rejects in a mission without red wires (mission 1)", async () => {
      const game = makeGame({ id: "g1", mission: 1, status: "active", currentTurnPlayerId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeRevealReds("g1", "p1")).rejects.toThrow(
        "Reveal reds not available in this mission"
      );
    });

    it("rejects if not the active player's turn", async () => {
      const game = makeGame({ id: "g1", mission: 5, status: "active", currentTurnPlayerId: "p2" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeRevealReds("g1", "p1")).rejects.toThrow("Not your turn");
    });
  });

  describe("executeProposeDualCut", () => {
    it("sets pending dual cut with guess and returns game, wire, and target player", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "hidden", color: "blue", value: "3" });
      const targetPlayer = makePlayer({ id: "p2", gameId: "g1" });
      const ownMatchingWire = makeWire({ id: "w-own", gameId: "g1", playerId: "p1", status: "hidden", color: "blue", value: "3" });
      const updatedGame = { ...game, pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "3" };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([ownMatchingWire]);
      mockPlayersDb.getPlayerById.mockResolvedValue(targetPlayer);
      mockGamesDb.setPendingDualCut.mockResolvedValue(updatedGame);

      const result = await engine.executeProposeDualCut("g1", "p1", "w1", "3");

      expect(mockGamesDb.setPendingDualCut).toHaveBeenCalledWith("g1", "p1", "w1", "3");
      expect(result.game.pendingDualCutWireId).toBe("w1");
      expect(result.wire.id).toBe("w1");
      expect(result.targetPlayer.id).toBe("p2");
    });

    it("sets pending dual cut for a yellow target when the proposer holds a hidden yellow wire", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "hidden", color: "yellow", value: "7" });
      const targetPlayer = makePlayer({ id: "p2", gameId: "g1" });
      const ownYellowWire = makeWire({ id: "w-own", gameId: "g1", playerId: "p1", status: "hidden", color: "yellow", value: "9" });
      const updatedGame = { ...game, pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "7" };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([ownYellowWire]);
      mockPlayersDb.getPlayerById.mockResolvedValue(targetPlayer);
      mockGamesDb.setPendingDualCut.mockResolvedValue(updatedGame);

      const result = await engine.executeProposeDualCut("g1", "p1", "w1", "7");

      expect(mockGamesDb.setPendingDualCut).toHaveBeenCalledWith("g1", "p1", "w1", "7");
      expect(result.game.pendingDualCutWireId).toBe("w1");
    });

    it("rejects a blue-target guess if the proposer doesn't hold a matching hidden wire", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "hidden", color: "blue", value: "3" });
      const targetPlayer = makePlayer({ id: "p2", gameId: "g1" });
      const nonMatchingOwnWire = makeWire({ id: "w-own", gameId: "g1", playerId: "p1", status: "hidden", color: "blue", value: "5" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([nonMatchingOwnWire]);
      mockPlayersDb.getPlayerById.mockResolvedValue(targetPlayer);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow(
        "Must hold a matching wire to propose this guess"
      );
      expect(mockGamesDb.setPendingDualCut).not.toHaveBeenCalled();
    });

    it("rejects a yellow-target guess if the proposer doesn't hold a hidden yellow wire", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "hidden", color: "yellow", value: "7" });
      const targetPlayer = makePlayer({ id: "p2", gameId: "g1" });
      const nonYellowOwnWire = makeWire({ id: "w-own", gameId: "g1", playerId: "p1", status: "hidden", color: "blue", value: "7" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([nonYellowOwnWire]);
      mockPlayersDb.getPlayerById.mockResolvedValue(targetPlayer);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "7")).rejects.toThrow(
        "Must hold a yellow wire to propose this guess"
      );
      expect(mockGamesDb.setPendingDualCut).not.toHaveBeenCalled();
    });

    it("rejects if a dual cut is already pending", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1", pendingDualCutWireId: "w1" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeProposeDualCut("g1", "p1", "w2", "3")).rejects.toThrow("Dual cut already pending");
    });

    it("rejects if the player targets their own wire", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p1", status: "hidden" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow("Cannot target your own wire with dual cut");
    });

    it("rejects if wire is already cut", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "cut" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow("Wire already cut or revealed");
    });

    it("rejects targeting a fully-cut player's wire (#152 interaction: they have no hidden wires to target)", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      // A player skipped by advanceTurn's auto-skip has zero hidden wires —
      // any wire of theirs the proposer could reference is already 'cut',
      // so this hits the same existing status guard, not new logic.
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "cut" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow("Wire already cut or revealed");
    });

    it("rejects if wire has no value", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "hidden", value: null as unknown as string });
      const targetPlayer = makePlayer({ id: "p2", gameId: "g1" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockPlayersDb.getPlayerById.mockResolvedValue(targetPlayer);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow("Wire has no value");
    });

    it("rejects if DB rejects concurrent propose (TOCTOU guard)", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "hidden", color: "blue", value: "3" });
      const targetPlayer = makePlayer({ id: "p2", gameId: "g1" });
      const ownMatchingWire = makeWire({ id: "w-own", gameId: "g1", playerId: "p1", status: "hidden", color: "blue", value: "3" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([ownMatchingWire]);
      mockPlayersDb.getPlayerById.mockResolvedValue(targetPlayer);
      mockGamesDb.setPendingDualCut.mockRejectedValueOnce(new Error("Dual cut already pending"));

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow("Dual cut already pending");
    });

    it("rejects if target wire does not exist", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(null);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow("Wire not found");
    });

    it("rejects if target wire belongs to a different game", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g2", playerId: "p2", status: "hidden" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow("Wire does not belong to this game");
    });

    it("rejects if target player is not found", async () => {
      const game = makeGame({ id: "g1", status: "active", currentTurnPlayerId: "p1" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", status: "hidden" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockPlayersDb.getPlayerById.mockResolvedValue(null);

      await expect(engine.executeProposeDualCut("g1", "p1", "w1", "3")).rejects.toThrow("Player not found");
    });
  });

  describe("executeRespondDualCut", () => {
    it("accepted: true reveals the target wire and returns phase=completing", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", value: "5", status: "hidden" });
      const revealedWire = { ...wire, status: "revealed" as const };

      mockGamesDb.getGameById
        .mockResolvedValueOnce(game)
        .mockResolvedValueOnce(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockWiresDb.updateWireStatus.mockResolvedValue(revealedWire);

      const result = await engine.executeRespondDualCut("g1", "p2", true);

      expect(result.phase).toBe("completing");
      expect(result.updatedWires[0].status).toBe("revealed");
      expect(mockTokensDb.createInfoToken).not.toHaveBeenCalled();
      expect(mockGamesDb.clearPendingDualCut).not.toHaveBeenCalled();
    });

    // #190 Phase B negative path: red is never cut, full stop — an
    // ACCEPTED guess against a hidden red wire must not reveal it toward
    // completion; it's an instant loss just like a rejected one. Without
    // this guard, this branch would have gone straight to updateWireStatus
    // (revealed) and let executeCompleteDualCut cut the red wire.
    it("accepted: true (red wire) is an instant loss, never reveals toward completion (checkRedSave seam, no save available)", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "3.5",
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "red", value: "3.5", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };
      const lostGame = { ...clearedGame, status: "lost" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockGamesDb.updateGameStatus.mockResolvedValue(lostGame);

      const result = await engine.executeRespondDualCut("g1", "p2", true);

      expect(result.phase).toBe("game_over");
      expect(result.game.status).toBe("lost");
      expect(mockWiresDb.updateWireStatus).not.toHaveBeenCalled();
      expect(mockTokensDb.createInfoToken).not.toHaveBeenCalled();
    });

    it("accepted: false (blue wire) places info token with actual number, advances detonator", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
        detonatorPosition: 0, detonatorMax: 3,
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "blue", value: "3", status: "hidden" });
      const turn = makeTurn({ id: "t1", gameId: "g1", playerId: "p1", actionType: "dual_cut" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };
      const detonatedGame = { ...clearedGame, detonatorPosition: 1 };
      const players = [makePlayer({ id: "p1", gameId: "g1" }), makePlayer({ id: "p2", gameId: "g1" })];

      mockGamesDb.getGameById
        .mockResolvedValueOnce(game)
        .mockResolvedValueOnce(detonatedGame);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockGamesDb.updateDetonator.mockResolvedValue(detonatedGame);
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...detonatedGame, currentTurnPlayerId: "p2" });

      const result = await engine.executeRespondDualCut("g1", "p2", false);

      expect(result.phase).toBe("fail");
      expect(mockTokensDb.createInfoToken).toHaveBeenCalledWith("g1", "w1", "3");
      expect(mockGamesDb.updateDetonator).toHaveBeenCalledWith("g1", 1);
    });

    it("accepted: false (yellow wire) places 'YELLOW' info token", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "2",
        detonatorPosition: 0, detonatorMax: 3,
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "yellow", value: "2", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };
      const detonatedGame = { ...clearedGame, detonatorPosition: 1 };

      mockGamesDb.getGameById
        .mockResolvedValueOnce(game)
        .mockResolvedValueOnce(detonatedGame);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockGamesDb.updateDetonator.mockResolvedValue(detonatedGame);
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([makePlayer({ id: "p1" }), makePlayer({ id: "p2" })]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...detonatedGame, currentTurnPlayerId: "p2" });

      const result = await engine.executeRespondDualCut("g1", "p2", false);

      expect(result.phase).toBe("fail");
      expect(mockTokensDb.createInfoToken).toHaveBeenCalledWith("g1", "w1", "YELLOW");
    });

    it("accepted: false (red wire) triggers immediate game over", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "1",
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "red", value: "1", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };
      const lostGame = { ...clearedGame, status: "lost" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockGamesDb.updateGameStatus.mockResolvedValue(lostGame);

      const result = await engine.executeRespondDualCut("g1", "p2", false);

      expect(result.phase).toBe("game_over");
      expect(result.game.status).toBe("lost");
      expect(mockTokensDb.createInfoToken).not.toHaveBeenCalled();
      expect(mockGamesDb.updateDetonator).not.toHaveBeenCalled();
    });

    it("rejects if there is no pending dual cut", async () => {
      const game = makeGame({ id: "g1", status: "active" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeRespondDualCut("g1", "p2", true)).rejects.toThrow("No pending dual cut");
    });

    it("rejects if the game does not exist", async () => {
      mockGamesDb.getGameById.mockResolvedValue(null);

      await expect(engine.executeRespondDualCut("g1", "p2", true)).rejects.toThrow("Game not found");
    });

    it("rejects if the game is not active", async () => {
      const game = makeGame({ id: "g1", status: "setup" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeRespondDualCut("g1", "p2", true)).rejects.toThrow("Game is not active");
    });

    it("rejects if the pending wire no longer exists", async () => {
      const game = makeGame({
        id: "g1", status: "active",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "3",
      });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(null);

      await expect(engine.executeRespondDualCut("g1", "p2", true)).rejects.toThrow("Wire not found");
    });

    it("rejects if the responding player does not own the wire", async () => {
      const game = makeGame({
        id: "g1", status: "active",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "3",
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p3" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);

      await expect(engine.executeRespondDualCut("g1", "p2", true)).rejects.toThrow("Not your wire to respond to");
    });

    it("game over when last life lost on blue wrong guess", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
        detonatorPosition: 2, detonatorMax: 3,
      });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "blue", value: "7" });
      const turn = makeTurn({ id: "t1" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };
      const lostGame = { ...clearedGame, status: "lost" as const, detonatorPosition: 3 };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(wire);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockGamesDb.updateDetonator.mockResolvedValue(lostGame);
      mockGamesDb.updateGameStatus.mockResolvedValue(lostGame);

      const result = await engine.executeRespondDualCut("g1", "p2", false);

      expect(result.phase).toBe("game_over");
      expect(mockGamesDb.updateGameStatus).toHaveBeenCalledWith("g1", "lost");
      expect(result.game.status).toBe("lost");
    });
  });

  describe("executeCompleteDualCut", () => {
    it("cuts both wires (blue target: same value), creates turn record, advances turn", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "blue", value: "5", status: "revealed" });
      const ownWire = makeWire({ id: "w2", gameId: "g1", playerId: "p1", color: "blue", value: "5", status: "hidden" });
      const turn = makeTurn({ id: "t1", gameId: "g1", playerId: "p1", actionType: "dual_cut" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };
      const players = [makePlayer({ id: "p1", gameId: "g1" }), makePlayer({ id: "p2", gameId: "g1" })];

      mockGamesDb.getGameById
        .mockResolvedValueOnce(game)
        .mockResolvedValueOnce(clearedGame);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(targetWire)
        .mockResolvedValueOnce(ownWire);
      mockWiresDb.updateWireStatus
        .mockResolvedValueOnce({ ...targetWire, status: "cut" as const })
        .mockResolvedValueOnce({ ...ownWire, status: "cut" as const });
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...clearedGame, currentTurnPlayerId: "p2" });

      const result = await engine.executeCompleteDualCut("g1", "p1", "w2");

      expect(result.turn.result).toBe("success");
      expect(result.updatedWires).toHaveLength(2);
      expect(result.updatedWires.every(w => w.status === "cut")).toBe(true);
      expect(mockGamesDb.clearPendingDualCut).toHaveBeenCalledWith("g1");
    });

    it("cuts both wires (yellow target: any yellow own wire)", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "2",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "yellow", value: "2", status: "revealed" });
      const ownWire = makeWire({ id: "w2", gameId: "g1", playerId: "p1", color: "yellow", value: "3", status: "hidden" });
      const turn = makeTurn({ id: "t1" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };

      mockGamesDb.getGameById
        .mockResolvedValueOnce(game)
        .mockResolvedValueOnce(clearedGame);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(targetWire)
        .mockResolvedValueOnce(ownWire);
      mockWiresDb.updateWireStatus
        .mockResolvedValueOnce({ ...targetWire, status: "cut" as const })
        .mockResolvedValueOnce({ ...ownWire, status: "cut" as const });
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "hidden" })]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([makePlayer({ id: "p1" }), makePlayer({ id: "p2" })]);
      mockGamesDb.updateCurrentTurn.mockResolvedValue({ ...clearedGame, currentTurnPlayerId: "p2" });

      const result = await engine.executeCompleteDualCut("g1", "p1", "w2");

      expect(result.turn.result).toBe("success");
    });

    it("rejects (blue target) if own wire doesn't match value", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "blue", value: "5", status: "revealed" });
      const ownWire = makeWire({ id: "w2", gameId: "g1", playerId: "p1", color: "blue", value: "3", status: "hidden" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(targetWire)
        .mockResolvedValueOnce(ownWire);

      await expect(engine.executeCompleteDualCut("g1", "p1", "w2")).rejects.toThrow("Must reveal a wire with the same number");
    });

    it("rejects (yellow target) if own wire isn't yellow", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "2",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "yellow", value: "2", status: "revealed" });
      const ownWire = makeWire({ id: "w2", gameId: "g1", playerId: "p1", color: "blue", value: "2", status: "hidden" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(targetWire)
        .mockResolvedValueOnce(ownWire);

      await expect(engine.executeCompleteDualCut("g1", "p1", "w2")).rejects.toThrow("Must reveal a yellow wire");
    });

    it("rejects if not the proposer", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeCompleteDualCut("g1", "p2", "w2")).rejects.toThrow("Not your turn to complete dual cut");
    });

    it("rejects if target wire is not revealed", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", value: "5", status: "hidden" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValue(targetWire);

      await expect(engine.executeCompleteDualCut("g1", "p1", "w2")).rejects.toThrow("Target wire is not revealed");
    });

    // #190 Phase B defense-in-depth: should be unreachable in practice
    // (executeRespondDualCut's accept branch already blocks a red target
    // from ever reaching 'revealed'), but a completion step must never be
    // the one place that actually cuts a red wire if that guard is ever
    // bypassed.
    it("target wire is red (defense in depth) — instant loss, never cuts", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "3.5",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "red", value: "3.5", status: "revealed" });
      const turn = makeTurn({ id: "t1" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };
      const lostGame = { ...clearedGame, status: "lost" as const };

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById.mockResolvedValueOnce(targetWire);
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "fail" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockGamesDb.updateGameStatus.mockResolvedValue(lostGame);

      const result = await engine.executeCompleteDualCut("g1", "p1", "w2");

      expect(result.game.status).toBe("lost");
      expect(result.turn.result).toBe("fail");
      expect(mockWiresDb.updateWireStatus).not.toHaveBeenCalled();
    });

    it("rejects if the game does not exist", async () => {
      mockGamesDb.getGameById.mockResolvedValue(null);

      await expect(engine.executeCompleteDualCut("g1", "p1", "w2")).rejects.toThrow("Game not found");
    });

    it("rejects if the game is not active", async () => {
      const game = makeGame({ id: "g1", status: "setup" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeCompleteDualCut("g1", "p1", "w2")).rejects.toThrow("Game is not active");
    });

    it("rejects if there is no pending dual cut", async () => {
      const game = makeGame({ id: "g1", status: "active" });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await expect(engine.executeCompleteDualCut("g1", "p1", "w2")).rejects.toThrow("No pending dual cut");
    });

    it("rejects if own wire does not exist", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", value: "5", status: "revealed" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(targetWire)
        .mockResolvedValueOnce(null);

      await expect(engine.executeCompleteDualCut("g1", "p1", "w2")).rejects.toThrow("Wire not found");
    });

    it("rejects if own wire belongs to a different game", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "blue", value: "5", status: "revealed" });
      const ownWire = makeWire({ id: "w2", gameId: "g2", playerId: "p1", color: "blue", value: "5", status: "hidden" });

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(targetWire)
        .mockResolvedValueOnce(ownWire);

      await expect(engine.executeCompleteDualCut("g1", "p1", "w2")).rejects.toThrow("Wire does not belong to this game");
    });

    it("marks the game won when all wires are cut after completing the dual cut", async () => {
      const game = makeGame({
        id: "g1", status: "active", currentTurnPlayerId: "p1",
        pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5",
      });
      const targetWire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", color: "blue", value: "5", status: "revealed" });
      const ownWire = makeWire({ id: "w2", gameId: "g1", playerId: "p1", color: "blue", value: "5", status: "hidden" });
      const turn = makeTurn({ id: "t1", gameId: "g1", playerId: "p1", actionType: "dual_cut" });
      const clearedGame = { ...game, pendingDualCutWireId: null, pendingDualCutProposerId: null, pendingDualCutGuessedValue: null };
      const wonGame = { ...clearedGame, status: "won" as const };

      mockGamesDb.getGameById
        .mockResolvedValueOnce(game)
        .mockResolvedValueOnce(clearedGame);
      mockWiresDb.getWireById
        .mockResolvedValueOnce(targetWire)
        .mockResolvedValueOnce(ownWire);
      mockWiresDb.updateWireStatus
        .mockResolvedValueOnce({ ...targetWire, status: "cut" as const })
        .mockResolvedValueOnce({ ...ownWire, status: "cut" as const });
      mockTurnsDb.createTurn.mockResolvedValue(turn);
      mockTurnsDb.updateTurnResult.mockResolvedValue({ ...turn, result: "success" });
      mockGamesDb.clearPendingDualCut.mockResolvedValue(clearedGame);
      mockWiresDb.getWiresByValueColorAndGame.mockResolvedValue([makeWire({ status: "hidden" })]);
      // All wires cut -> checkWinCondition returns true
      mockWiresDb.getWiresByGameId.mockResolvedValue([makeWire({ status: "cut" }), makeWire({ status: "cut" })]);
      mockGamesDb.updateGameStatus.mockResolvedValue(wonGame);

      const result = await engine.executeCompleteDualCut("g1", "p1", "w2");

      expect(mockGamesDb.updateGameStatus).toHaveBeenCalledWith("g1", "won");
      expect(mockGamesDb.updateCurrentTurn).not.toHaveBeenCalled();
      expect(result.game.status).toBe("won");
    });
  });

  // #431 — leave_game path: host-closes-room, non-host seat departure, and
  // the per-game dispatch point for a non-host mid-game leave.
  describe("leaveGame", () => {
    beforeEach(() => {
      // A prior describe block's `mockResolvedValueOnce` queue can leak an
      // unconsumed entry past `vi.clearAllMocks()` (it clears call history,
      // not a still-queued implementation). Full reset here so every test
      // below sees exactly the mock it sets up, nothing carried over.
      mockGamesDb.getGameById.mockReset();
      mockPlayersDb.getPlayerById.mockReset();
      mockPlayersDb.getPlayersByGameId.mockReset();
    });

    it("closes the room when the host (captain) leaves, in every phase", async () => {
      for (const status of ["waiting", "setup", "active", "won", "lost"] as const) {
        vi.clearAllMocks();
        const game = makeGame({ id: "g1", status, captainId: "p1" });
        mockGamesDb.getGameById.mockResolvedValue(game);
        mockPlayersDb.getPlayerById.mockResolvedValue(makePlayer({ id: "p1", gameId: "g1" }));

        const result = await engine.leaveGame("g1", "p1");

        expect(result.outcome).toBe("room_closed");
        expect(mockGamesDb.deleteGame).toHaveBeenCalledWith("g1");
        // Captaincy never reassigns — deleting the room, not the player row,
        // is what keeps "no live room with a null captainId" true. Nothing
        // here ever writes captain_id.
        expect(mockGamesDb.updateGameCaptain).not.toHaveBeenCalled();
        // The non-host departure path (delete-player / renumber) must not
        // also run for a host departure.
        expect(mockPlayersDb.deletePlayer).not.toHaveBeenCalled();
      }
    });

    it("removes a non-host player and frees their seat in the lobby", async () => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      const leaver = makePlayer({ id: "p2", gameId: "g1", name: "Bob", seatOrder: 1 });
      const remaining = [makePlayer({ id: "p1", gameId: "g1", name: "Alice", seatOrder: 0 })];

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(leaver);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(remaining);

      const result = await engine.leaveGame("g1", "p2");

      expect(mockPlayersDb.deletePlayer).toHaveBeenCalledWith("p2");
      expect(mockPlayersDb.renumberSeats).toHaveBeenCalledWith("g1");
      expect(mockGamesDb.deleteGame).not.toHaveBeenCalled();
      expect(result).toEqual({ outcome: "left", leftPlayer: leaver, players: remaining, gameEnded: false });
    });

    it("removes a non-host player mid-game without ending the game, for a game type with no decided branch yet (documented dispatch default)", async () => {
      // Spades (#433) isn't built yet — this is the dispatch point's
      // documented no-op default, still exercised here now that wire-game
      // (#432) and Flip (#434) both have their own real branches (see their
      // describe blocks below). Using 'spades' keeps this test honestly
      // testing the undecided-branch default.
      const game = makeGame({ id: "g1", status: "active", captainId: "p1", gameType: "spades" });
      const leaver = makePlayer({ id: "p2", gameId: "g1", seatOrder: 1 });
      const remaining = [makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 })];

      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(leaver);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(remaining);

      const result = await engine.leaveGame("g1", "p2");

      expect(mockGamesDb.updateGameStatus).not.toHaveBeenCalled();
      expect(result).toEqual({ outcome: "left", leftPlayer: leaver, players: remaining, gameEnded: false });
    });

    it("is a no-op when the game no longer exists (double leave / raced room close)", async () => {
      mockGamesDb.getGameById.mockResolvedValue(null);

      const result = await engine.leaveGame("gone", "p1");

      expect(result).toEqual({ outcome: "noop" });
      expect(mockPlayersDb.deletePlayer).not.toHaveBeenCalled();
      expect(mockGamesDb.deleteGame).not.toHaveBeenCalled();
    });

    it("is a no-op when the player is already gone (double leave)", async () => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(null);

      const result = await engine.leaveGame("g1", "p2");

      expect(result).toEqual({ outcome: "noop" });
      expect(mockPlayersDb.deletePlayer).not.toHaveBeenCalled();
    });

    it("is a no-op when the player belongs to a different game (stale connection info)", async () => {
      const game = makeGame({ id: "g1", status: "waiting", captainId: "p1" });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayerById.mockResolvedValue(makePlayer({ id: "p2", gameId: "g-other" }));

      const result = await engine.leaveGame("g1", "p2");

      expect(result).toEqual({ outcome: "noop" });
      expect(mockPlayersDb.deletePlayer).not.toHaveBeenCalled();
    });

    // #432 — Wire Game's non-host mid-game leave: the mission ends but the
    // room survives (contrast with the host case above, which deletes the
    // room). Every mid-game phase (setup/active/won/lost) should end the
    // mission the same way; the host-leave describe block above already
    // covers the analogous "every phase" requirement for room_closed.
    describe("#432 — Wire Game non-host mid-game leave ends the mission, room survives", () => {
      for (const status of ["setup", "active", "won", "lost"] as const) {
        it(`ends the mission and resets the room to waiting from '${status}'`, async () => {
          const game = makeGame({ id: "g1", status, captainId: "p1", gameType: "wire-game" });
          const leaver = makePlayer({ id: "p2", gameId: "g1", name: "Bob", seatOrder: 1 });
          const remaining = [makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 })];

          mockGamesDb.getGameById.mockResolvedValue(game);
          mockPlayersDb.getPlayerById.mockResolvedValue(leaver);
          mockPlayersDb.getPlayersByGameId.mockResolvedValue(remaining);

          const result = await engine.leaveGame("g1", "p2");

          expect(result).toEqual({ outcome: "left", leftPlayer: leaver, players: remaining, gameEnded: true });

          // The room is NOT destroyed — contrast with the host case.
          expect(mockGamesDb.deleteGame).not.toHaveBeenCalled();

          // The leaver's seat actually frees and is re-joinable.
          expect(mockPlayersDb.deletePlayer).toHaveBeenCalledWith("p2");
          expect(mockPlayersDb.renumberSeats).toHaveBeenCalledWith("g1");

          // This mission's state is genuinely torn down, not hidden —
          // same cleanup executeNextMission does before dealing again.
          expect(mockTurnsDb.deleteByGameId).toHaveBeenCalledWith("g1");
          expect(mockWiresDb.deleteByGameId).toHaveBeenCalledWith("g1");
          expect(mockCandidatesDb.deleteByGameId).toHaveBeenCalledWith("g1");
          expect(mockTokensDb.deleteValidationTokensByGameId).toHaveBeenCalledWith("g1");
          expect(mockPlayersDb.resetDoubleDetectorForGame).toHaveBeenCalledWith("g1");
          expect(mockPlayersDb.resetReadyAndSetupForGame).toHaveBeenCalledWith("g1");
          expect(mockGamesDb.clearPendingDualCut).toHaveBeenCalledWith("g1");

          // The room reaches a genuine, restartable 'waiting' state — no
          // pending turn or detonator progress bleeding into the next deal.
          expect(mockGamesDb.updateDetonator).toHaveBeenCalledWith("g1", 0);
          expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", null);
          expect(mockGamesDb.updateGameStatus).toHaveBeenCalledWith("g1", "waiting");
        });
      }

      it("leaves the room restartable: a subsequent startGame deals fresh rather than rejecting or resuming", async () => {
        // Not just "status flipped" — actually drive the reset room through
        // startGame's own captain-only/waiting-only guards and confirm it
        // deals a brand new wire set, proving the reset didn't leave
        // anything (a stale status, a stale wire) behind to bleed through
        // or block the restart.
        const midGame = makeGame({ id: "g1", status: "active", captainId: "p1", gameType: "wire-game" });
        const leaver = makePlayer({ id: "p2", gameId: "g1", seatOrder: 1 });
        const remainingAfterLeave = [
          makePlayer({ id: "p1", gameId: "g1", seatOrder: 0, ready: false }),
        ];

        mockGamesDb.getGameById.mockResolvedValue(midGame);
        mockPlayersDb.getPlayerById.mockResolvedValue(leaver);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue(remainingAfterLeave);

        const leaveResult = await engine.leaveGame("g1", "p2");
        expect(leaveResult).toMatchObject({ outcome: "left", gameEnded: true });
        expect(mockGamesDb.updateGameStatus).toHaveBeenCalledWith("g1", "waiting");

        // Now simulate the room as the reset left it: 'waiting', captain
        // still seated, the sole remaining player re-readies.
        const resetGame = { ...midGame, status: "waiting" as const };
        const readyPlayer = { ...remainingAfterLeave[0]!, ready: true };
        mockGamesDb.getGameById.mockResolvedValue(resetGame);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue([readyPlayer]);
        mockGamesDb.updateMission.mockResolvedValue(resetGame);
        mockGamesDb.updateDetonator.mockResolvedValue(resetGame);
        mockGamesDb.updateGameStatus.mockResolvedValue({ ...resetGame, status: "setup" });
        mockGamesDb.updateCurrentTurn.mockResolvedValue(resetGame);
        mockGamesDb.updateDetonatorMax.mockResolvedValue(resetGame);
        mockWiresDb.createWires.mockImplementation(async (gameId, dealt) =>
          dealt.map((wire) => makeWire({ id: `fresh-${wire.rackPosition}`, gameId, ...wire })),
        );

        const startResult = await engine.startGame("g1", "p1", 1);

        // Didn't throw "Game already started" (would have, had status not
        // actually reset) — dealt an entirely new wire set instead of
        // resuming/reusing anything from the abandoned mission.
        expect(startResult.wires.length).toBeGreaterThan(0);
        expect(startResult.wires.every((w) => w.id.startsWith("fresh-"))).toBe(true);
      });
    });

    // #434 — Flip's non-host mid-game leave: the game continues (contrast
    // with #432's Wire Game, which always ends the mission) UNLESS the
    // departure takes the room below Flip's registry floor of 3, in which
    // case it behaves like a host leave instead (room deleted, no lobby left
    // to continue in).
    describe("#434 — Flip non-host mid-game leave continues the game, or ends it below the 3-player floor", () => {
      it("continues the game with 3+ players remaining: engine state updated, score history kept, room not deleted", async () => {
        const game = makeGame({ id: "g1", status: "active", captainId: "p1", gameType: "flip" });
        const leaver = makePlayer({ id: "p2", gameId: "g1", name: "Bob", seatOrder: 1 });
        // 3 remain after p2's row is deleted — at the floor, not below it.
        const remaining = [
          makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 }),
          makePlayer({ id: "p3", gameId: "g1", seatOrder: 1 }),
          makePlayer({ id: "p4", gameId: "g1", seatOrder: 2 }),
        ];
        const storedState = { players: [{ id: "p2", status: "active" }], phase: "awaiting-round-start", dealerIndex: 0 };
        const row = (playerId: string, score: number) =>
          ({ gameId: "g1", roundNumber: 1, playerId, score, busted: false, flip7: false, breakdown: null });
        mockFlipGamesDb.getFlipRoundScores.mockResolvedValueOnce([row("p1", 30), row("p2", 12)]);

        mockGamesDb.getGameById.mockResolvedValue(game);
        mockPlayersDb.getPlayerById.mockResolvedValue(leaver);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue(remaining);
        mockFlipGamesDb.getFlipGameState.mockResolvedValue(storedState);

        const result = await engine.leaveGame("g1", "p2");

        expect(result).toEqual({ outcome: "left", leftPlayer: leaver, players: remaining, gameEnded: false });
        expect(mockGamesDb.deleteGame).not.toHaveBeenCalled();

        // The engine's own leaveGame ran against the loaded state and the
        // result was persisted.
        expect(mockFlipGamesDb.getFlipGameState).toHaveBeenCalledWith("g1");
        expect(mockFlipGamesDb.saveFlipGameState).toHaveBeenCalledTimes(1);
        const [savedGameId, savedState] = mockFlipGamesDb.saveFlipGameState.mock.calls[0]!;
        expect(savedGameId).toBe("g1");
        expect((savedState as { players: { id: string; status: string }[] }).players[0]).toMatchObject({
          id: "p2",
          status: "left",
          // #471 — only the leaver's own finished rounds go with them.
          roundsBeforeLeaving: [{ roundNumber: 1, score: 12, busted: false, flip7: false, breakdown: null }],
        });

        // Deleting the player deletes their score rows, so the read comes first.
        expect(mockFlipGamesDb.getFlipRoundScores.mock.invocationCallOrder[0])
          .toBeLessThan(mockPlayersDb.deletePlayer.mock.invocationCallOrder[0]!);
        expect(mockFlipGamesDb.recordFlipRoundScores).not.toHaveBeenCalled();
      });

      it.each([
        { prior: 0, phase: "awaiting-round-start", winnerId: null },
        { prior: 196, phase: "game-over", winnerId: "p1" },
      ])("records the survivors' round when the last active player leaves ($phase)", async ({ prior, phase, winnerId }) => {
        const game = makeGame({ id: "g1", status: "active", captainId: "p1", gameType: "flip" });
        const seats = ["p1", "p2", "p3", "p4"].map((id, seatOrder) =>
          makePlayer({ id, gameId: game.id, seatOrder }),
        );
        const roundNumber = prior ? 5 : 1;
        const before = buildFlipGameState({
          players: seats,
          hands: {
            p1: flipCards(["7"]),
            p2: flipCards(["8"]),
            p3: flipCards(["9"]),
            p4: flipCards(["10"]),
          },
          statuses: { p1: "frozen", p2: "frozen", p3: "frozen" },
          totalScores: { p1: prior },
          turnPlayerId: "p4",
          roundNumber,
          random: () => 0.5,
        });
        mockGamesDb.getGameById.mockResolvedValue(game);
        mockPlayersDb.getPlayerById.mockResolvedValue(seats[3]!);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue(seats.slice(0, 3));
        mockFlipGamesDb.getFlipGameState.mockResolvedValue(before);

        await engine.leaveGame("g1", "p4");

        expect(mockFlipGamesDb.saveFlipGameState).toHaveBeenCalledWith("g1", expect.objectContaining({
          phase, winnerId,
        }));
        expect(mockFlipGamesDb.recordFlipRoundScores).toHaveBeenCalledTimes(1);
        const [gameId, round, scores] = mockFlipGamesDb.recordFlipRoundScores.mock.calls[0]!;
        expect([gameId, round]).toEqual(["g1", roundNumber]);
        expect(scores.map((row) => [row.playerId, row.score, row.breakdown?.total])).toEqual([
          ["p1", 7, 7], ["p2", 8, 8], ["p3", 9, 9],
        ]);
      });

      it("ends the game (room_closed) when the departure takes the room below the 3-player floor", async () => {
        const game = makeGame({ id: "g1", status: "active", captainId: "p1", gameType: "flip" });
        const leaver = makePlayer({ id: "p2", gameId: "g1", seatOrder: 1 });
        // Only 2 remain — below Flip's floor of 3.
        const remaining = [makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 })];

        mockGamesDb.getGameById.mockResolvedValue(game);
        mockPlayersDb.getPlayerById.mockResolvedValue(leaver);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue(remaining);

        const result = await engine.leaveGame("g1", "p2");

        expect(result).toEqual({ outcome: "room_closed", reason: "Not enough players remain. The game has ended." });
        // Below-floor behaves exactly like a host leave: the room itself is
        // deleted, not just marked ended — no lobby survives to continue in.
        expect(mockGamesDb.deleteGame).toHaveBeenCalledWith("g1");
        // The below-floor short-circuit never touches Flip state at all —
        // there is no continuing game left to update.
        expect(mockFlipGamesDb.getFlipGameState).not.toHaveBeenCalled();
        expect(mockFlipGamesDb.saveFlipGameState).not.toHaveBeenCalled();
      });

      it("still lets a player leave when no Flip state row is found", async () => {
        const game = makeGame({ id: "g1", status: "active", captainId: "p1", gameType: "flip" });
        const leaver = makePlayer({ id: "p2", gameId: "g1", seatOrder: 1 });
        const remaining = [
          makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 }),
          makePlayer({ id: "p3", gameId: "g1", seatOrder: 1 }),
          makePlayer({ id: "p4", gameId: "g1", seatOrder: 2 }),
        ];

        mockGamesDb.getGameById.mockResolvedValue(game);
        mockPlayersDb.getPlayerById.mockResolvedValue(leaver);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue(remaining);
        mockFlipGamesDb.getFlipGameState.mockResolvedValue(null);

        const result = await engine.leaveGame("g1", "p2");

        expect(result).toEqual({ outcome: "left", leftPlayer: leaver, players: remaining, gameEnded: false });
        expect(mockFlipGamesDb.saveFlipGameState).not.toHaveBeenCalled();
      });

      it("does not end the game — Flip's non-host leave is a continue, unlike Wire Game's #432 end-the-mission", async () => {
        // Same setup as the 3-remaining continue case above, phrased as an
        // explicit contrast so a future refactor can't quietly blur the two.
        const game = makeGame({ id: "g1", status: "active", captainId: "p1", gameType: "flip" });
        const leaver = makePlayer({ id: "p2", gameId: "g1", seatOrder: 1 });
        const remaining = [
          makePlayer({ id: "p1", gameId: "g1", seatOrder: 0 }),
          makePlayer({ id: "p3", gameId: "g1", seatOrder: 1 }),
          makePlayer({ id: "p4", gameId: "g1", seatOrder: 2 }),
        ];

        mockGamesDb.getGameById.mockResolvedValue(game);
        mockPlayersDb.getPlayerById.mockResolvedValue(leaver);
        mockPlayersDb.getPlayersByGameId.mockResolvedValue(remaining);
        mockFlipGamesDb.getFlipGameState.mockResolvedValue({ players: [{ id: "p2", status: "active" }], phase: "awaiting-round-start", dealerIndex: 0 });

        const result = await engine.leaveGame("g1", "p2");

        expect(result).toMatchObject({ outcome: "left", gameEnded: false });
        // No wire-game-style room reset ever runs for Flip.
        expect(mockGamesDb.updateGameStatus).not.toHaveBeenCalled();
        expect(mockGamesDb.updateCurrentTurn).not.toHaveBeenCalled();
      });
    });
  });
});
