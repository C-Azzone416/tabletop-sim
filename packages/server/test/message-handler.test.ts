import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { WebSocket } from "ws";
import { DEV_SEAT_SWITCH_CLOSE_CODE, getGameById } from "@tabletop/shared";
import { makeGame, makePlayer, makeWire, makeTurn, resetIds } from "./fixtures.js";

// Mock the engine and DB modules
vi.mock("../src/engine/game-engine.js", () => ({
  createGame: vi.fn(),
  joinGame: vi.fn(),
  startGame: vi.fn(),
  startFlipRoom: vi.fn(),
  completeSetup: vi.fn(),
  executePlaceInfoToken: vi.fn(),
  executeProposeDualCut: vi.fn(),
  executeRespondDualCut: vi.fn(),
  executeCompleteDualCut: vi.fn(),
  executeSoloCut: vi.fn(),
  executeDoubleDetector: vi.fn(),
  executeRevealReds: vi.fn(),
  executePlayerReady: vi.fn(),
  executeCompleteSetup: vi.fn(),
  executeSelectOpponentWire: vi.fn(),
  executeAnswerWireQuestion: vi.fn(),
  executeNextTurn: vi.fn(),
  executeNextMission: vi.fn(),
  leaveGame: vi.fn(),
  updatePlayerCount: vi.fn(),
  assertCanUpdateLobbyConfig: vi.fn(),
}));

vi.mock("../src/db/games.js", () => ({
  getGameById: vi.fn(),
  getGameByJoinCode: vi.fn(),
  createGame: vi.fn(),
  updateGameStatus: vi.fn(),
  updateGameCaptain: vi.fn(),
  updateCurrentTurn: vi.fn(),
  updateDetonator: vi.fn(),
  updateMission: vi.fn(),
}));

vi.mock("../src/db/players.js", () => ({
  getPlayersByGameId: vi.fn(),
  getActivePlayerByProfileId: vi.fn(),
}));

vi.mock("../src/ws/connection-manager.js", () => ({
  registerConnection: vi.fn(),
  getConnectionInfo: vi.fn(),
  getGameSockets: vi.fn(),
  getPlayerSocket: vi.fn(),
  broadcastToGame: vi.fn(),
  getAuthenticatedUser: vi.fn(),
  setAuthenticatedUser: vi.fn(),
  removeConnection: vi.fn(),
  schedulePendingLeave: vi.fn(),
  cancelPendingLeave: vi.fn(),
  hasPendingLeave: vi.fn(),
  setLobbyConfig: vi.fn(),
  getLobbyConfig: vi.fn(),
  clearLobbyConfig: vi.fn(),
}));

vi.mock("../src/ws/state-broadcaster.js", () => ({
  publishGameState: vi.fn(),
  clearRoomTimers: vi.fn(),
  buildPlayerView: vi.fn((wires) => wires),
}));

vi.mock("../src/ws/flip-actions.js", () => ({
  executeFlipAction: vi.fn(),
}));

import * as engine from "../src/engine/game-engine.js";
import * as gamesDb from "../src/db/games.js";
import * as playersDb from "../src/db/players.js";
import * as connManager from "../src/ws/connection-manager.js";
import * as stateBroadcaster from "../src/ws/state-broadcaster.js";
import * as flipActions from "../src/ws/flip-actions.js";
import { handleMessage, handleDisconnect, DISCONNECT_GRACE_MS } from "../src/ws/message-handler.js";

const mockFlipActions = vi.mocked(flipActions);

const mockEngine = vi.mocked(engine);
const mockGamesDb = vi.mocked(gamesDb);
const mockPlayersDb = vi.mocked(playersDb);
const mockConnManager = vi.mocked(connManager);
const mockStateBroadcaster = vi.mocked(stateBroadcaster);

function mockSocket(): WebSocket {
  return {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket;
}

function lastSent(ws: WebSocket): unknown {
  const calls = (ws.send as ReturnType<typeof vi.fn>).mock.calls;
  return JSON.parse(calls[calls.length - 1][0] as string);
}

describe("message-handler", () => {
  beforeEach(() => {
    resetIds();
    vi.clearAllMocks();
    // #402 — handleStartGame now reads the game to route by type, so every
    // test needs gamesDb.getGameById to answer something. Defaulted to a wire
    // game here rather than per-test: vi.clearAllMocks() clears calls but NOT
    // implementations, so a flip game set by one test would otherwise leak
    // into every later one and silently send it down the flip branch. Flip
    // tests override this explicitly.
    mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "wire-game" }));
  });

  describe("message validation", () => {
    it("rejects invalid JSON", async () => {
      const ws = mockSocket();
      await handleMessage(ws, "not json{");
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid JSON" });
    });

    it("rejects message without type", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ foo: "bar" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects unknown message type", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "unknown_type" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects create_game with empty playerName", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "", gameType: "wire-game" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects create_game with name over 20 chars", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "A".repeat(21), gameType: "wire-game" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects create_game with missing gameType rather than defaulting", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.createGame).not.toHaveBeenCalled();
    });

    it("rejects create_game with an empty-string gameType", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "", maxPlayers: 4 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.createGame).not.toHaveBeenCalled();
    });

    // #437 — maxPlayers is required of the caller like gameType, no
    // client-side default. Shape check only; whether the number is actually
    // within the game's registry bounds is engine.createGame's job (tested
    // in game-engine.test.ts), not this layer's.
    it("rejects create_game with missing maxPlayers rather than defaulting", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "wire-game" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.createGame).not.toHaveBeenCalled();
    });

    it("rejects create_game with a non-numeric maxPlayers", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "wire-game", maxPlayers: "4" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.createGame).not.toHaveBeenCalled();
    });

    it("rejects create_game with a non-integer maxPlayers", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "wire-game", maxPlayers: 2.5 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.createGame).not.toHaveBeenCalled();
    });

    it("rejects create_game with maxPlayers below 1", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "wire-game", maxPlayers: 0 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.createGame).not.toHaveBeenCalled();
    });

    it("rejects join_game with missing joinCode", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "join_game", playerName: "Bob" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects propose_dual_cut with missing guessedValue", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "propose_dual_cut", targetWireId: "w1" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects solo_cut with missing wireValue", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "solo_cut" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects double_detector with missing second wire", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "double_detector", targetWireId: "w1" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects start_game with mission out of range", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "start_game", mission: 9 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects start_game with mission 0", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "start_game", mission: 0 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects start_game with non-integer mission", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "start_game", mission: 2.5 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects start_game with string mission", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "start_game", mission: "3" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects next_mission with mission out of range", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "next_mission", mission: 9 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });

    it("rejects next_mission with non-integer mission", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "next_mission", mission: 2.5 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });
  });

  describe("create_game", () => {
    it("creates a wire-game and sends game_created response", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", captainId: "p1", gameType: "wire-game" });
      const player = makePlayer({ id: "p1", name: "Alice" });

      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      mockEngine.createGame.mockResolvedValue({ game, player });

      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "wire-game", maxPlayers: 4 }));

      expect(mockEngine.createGame).toHaveBeenCalledWith("Alice", "wire-game", 4, "prof-1");
      expect(mockConnManager.registerConnection).toHaveBeenCalledWith(ws, "p1", "g1");
      const sent = lastSent(ws) as { type: string; game: unknown; player: unknown; lobbyConfig: unknown };
      expect(sent.type).toBe("game_created");
      // #329 — nothing has run yet that could have set a config for a room
      // that didn't exist a moment ago.
      expect(sent.lobbyConfig).toBeNull();
    });

    it("rejects an unknown gameType with a clear error and creates no room", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });

      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "checkers", maxPlayers: 4 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Unknown game type" });
      expect(mockEngine.createGame).not.toHaveBeenCalled();
      expect(mockConnManager.registerConnection).not.toHaveBeenCalled();
    });

    it("rejects a known-but-unavailable gameType (spades) and creates no room", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });

      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "spades", maxPlayers: 4 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Unknown game type" });
      expect(mockEngine.createGame).not.toHaveBeenCalled();
    });

    // #361's original acceptance criterion — "create_game accepts flip" —
    // which could not hold while the game was registered-but-unavailable.
    // #402 flipped the flag once the real path was walked end to end, and the
    // gate was always the registry's available flag rather than a hard-coded
    // id list, so this needed no production change to start passing.
    it("creates a flip game now that flip is available", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "gf", captainId: "pf", gameType: "flip" });
      const player = makePlayer({ id: "pf", name: "Alice" });

      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      mockEngine.createGame.mockResolvedValue({ game, player });

      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "flip", maxPlayers: 5 }));

      expect(mockEngine.createGame).toHaveBeenCalledWith("Alice", "flip", 5, "prof-1");
      expect(mockConnManager.registerConnection).toHaveBeenCalledWith(ws, "pf", "gf");
      expect((lastSent(ws) as { type: string }).type).toBe("game_created");
    });

    // #437 — the bounds check itself lives in engine.createGame (tested in
    // game-engine.test.ts, mocked here); this only confirms the error it
    // throws is on the safe-messages allowlist and reaches the client named,
    // rather than falling through to 'Internal error'.
    it("surfaces engine.createGame's 'Invalid player count' rejection to the client", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      mockEngine.createGame.mockRejectedValue(new Error("Invalid player count"));

      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "wire-game", maxPlayers: 99 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid player count" });
      expect(mockConnManager.registerConnection).not.toHaveBeenCalled();
    });

    // The registry is the allowlist, so a registered id and an unknown one
    // must stay clearly distinguishable — a real entry with its seat range,
    // versus nothing at all.
    it("recognises flip as a registered game id and checkers as not one", () => {
      expect(getGameById("flip")).toMatchObject({ id: "flip", minPlayers: 3, maxPlayers: 5 });
      expect(getGameById("checkers")).toBeUndefined();
    });
  });

  // #402 — start_game used to run engine.startGame for every game type, so a
  // Flip room got wire tiles dealt into it and no Flip state at all.
  describe("start_game routes by game type (#402)", () => {
    it("starts a flip room through startFlipRoom and broadcasts, not game_started", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", gameType: "flip", status: "active" });
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p0", gameId: "g1" });
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "flip" }));
      mockEngine.startFlipRoom.mockResolvedValue({ game, players: [makePlayer({ id: "p0" })] });

      await handleMessage(ws, JSON.stringify({ type: "start_game" }));

      expect(mockEngine.startFlipRoom).toHaveBeenCalledWith("g1", "p0");
      expect(mockEngine.startGame).not.toHaveBeenCalled();
      expect(mockStateBroadcaster.publishGameState).toHaveBeenCalled();
      // #329 — the lobby config preview stops being relevant once the room
      // leaves 'waiting'.
      expect(mockConnManager.clearLobbyConfig).toHaveBeenCalledWith("g1");
    });

    it("still starts a wire game through startGame, untouched", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", gameType: "wire-game", status: "setup" });
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p0", gameId: "g1" });
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "wire-game" }));
      mockEngine.startGame.mockResolvedValue({ game, players: [makePlayer({ id: "p0" })], wires: [], candidates: [] });
      mockConnManager.getGameSockets.mockReturnValue(new Map([["p0", ws]]));

      await handleMessage(ws, JSON.stringify({ type: "start_game", mission: 3 }));

      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p0", 3);
      expect(mockEngine.startFlipRoom).not.toHaveBeenCalled();
      // #329 — same cleanup as the Flip start path above.
      expect(mockConnManager.clearLobbyConfig).toHaveBeenCalledWith("g1");
    });

    it("surfaces a flip start rejection to the host rather than a generic error", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1" });
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "flip" }));
      mockEngine.startFlipRoom.mockRejectedValueOnce(new Error("Only the captain can start the game"));

      await handleMessage(ws, JSON.stringify({ type: "start_game" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Only the captain can start the game" });
      expect(mockStateBroadcaster.publishGameState).not.toHaveBeenCalled();
    });

    it("reports the Flip minimum if a third player left just before Start", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p0", gameId: "g1" });
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "flip" }));
      mockEngine.startFlipRoom.mockRejectedValueOnce(new Error("Need at least 3 players"));

      await handleMessage(ws, JSON.stringify({ type: "start_game" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Need at least 3 players" });
      expect(mockStateBroadcaster.publishGameState).not.toHaveBeenCalled();
    });

    it("names the seat-cap rejection instead of collapsing it to Internal error", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p0", gameId: "g1" });
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "flip" }));
      mockEngine.startFlipRoom.mockRejectedValueOnce(new Error("Flip seats at most 5 players"));

      await handleMessage(ws, JSON.stringify({ type: "start_game" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Flip seats at most 5 players" });
    });
  });

  // #387 — routing and shape validation for the Flip action path. The
  // authorization rules themselves live in flip-actions.ts and are tested in
  // flip-actions.test.ts; what matters here is that each message reaches
  // executeFlipAction with the ACTOR TAKEN FROM THE CONNECTION, and that a
  // rejection produces an error and no broadcast.
  describe("flip actions (#387)", () => {
    const connectFlip = () => {
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1" });
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "flip" }));
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([makePlayer({ id: "p1" })]);
    };

    it.each([
      ["flip_start_round", { kind: "start-round" }],
      ["flip_hit", { kind: "hit" }],
      ["flip_freeze", { kind: "freeze" }],
    ] as const)("routes %s to the action executor", async (type, expected) => {
      const ws = mockSocket();
      connectFlip();

      await handleMessage(ws, JSON.stringify({ type }));

      expect(mockFlipActions.executeFlipAction).toHaveBeenCalledWith("g1", "p1", expected);
      expect(mockStateBroadcaster.publishGameState).toHaveBeenCalled();
    });

    it.each([
      ["flip_choose_freeze_target", "choose-freeze-target"],
      ["flip_choose_flip3_target", "choose-flip3-target"],
    ] as const)("routes %s with its target", async (type, kind) => {
      const ws = mockSocket();
      connectFlip();

      await handleMessage(ws, JSON.stringify({ type, targetPlayerId: "p2" }));

      expect(mockFlipActions.executeFlipAction).toHaveBeenCalledWith("g1", "p1", {
        kind,
        targetPlayerId: "p2",
      });
    });

    // The authorization property, asserted at the transport boundary: the
    // acting id comes from the connection, so a client-supplied one is ignored
    // rather than honoured. There is no field for it in ClientMessage, but a
    // hand-rolled socket can still put one on the wire.
    it("ignores a client-supplied playerId and uses the connection's", async () => {
      const ws = mockSocket();
      connectFlip();

      await handleMessage(
        ws,
        JSON.stringify({ type: "flip_hit", playerId: "p2", targetPlayerId: "p2" }),
      );

      expect(mockFlipActions.executeFlipAction).toHaveBeenCalledWith("g1", "p1", { kind: "hit" });
    });

    it.each(["flip_choose_freeze_target", "flip_choose_flip3_target"])(
      "rejects %s with no targetPlayerId",
      async (type) => {
        const ws = mockSocket();
        connectFlip();

        await handleMessage(ws, JSON.stringify({ type }));

        expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
        expect(mockFlipActions.executeFlipAction).not.toHaveBeenCalled();
      },
    );

    it("rejects a flip action on a wire-game room", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1" });
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1", gameType: "wire-game" }));

      await handleMessage(ws, JSON.stringify({ type: "flip_hit" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Not a Flip game" });
      expect(mockFlipActions.executeFlipAction).not.toHaveBeenCalled();
    });

    it("rejects a flip action from a socket not in a game", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue(undefined);

      await handleMessage(ws, JSON.stringify({ type: "flip_hit" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Not connected to a game" });
      expect(mockFlipActions.executeFlipAction).not.toHaveBeenCalled();
    });

    // The safeMessages allowlist is a disclosure boundary: a player-caused
    // rejection is named so they can act on it, but anything unexpected from
    // the engine must not reach the wire.
    it.each([
      "Not your turn",
      "That player is not a legal target",
      "Only the player who flipped the card may choose its target",
      "Resolve the pending action card first",
    ])("names the player-caused rejection %s", async (message) => {
      const ws = mockSocket();
      connectFlip();
      mockFlipActions.executeFlipAction.mockRejectedValueOnce(new Error(message));

      await handleMessage(ws, JSON.stringify({ type: "flip_hit" }));

      expect(lastSent(ws)).toEqual({ type: "error", message });
    });

    it("does not leak an unexpected engine error to the client", async () => {
      const ws = mockSocket();
      connectFlip();
      mockFlipActions.executeFlipAction.mockRejectedValueOnce(
        new Error("cannot draw: shoe and discard are both empty"),
      );

      await handleMessage(ws, JSON.stringify({ type: "flip_hit" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Internal error" });
    });

    // A rejected action must change nothing and tell nobody but the caller.
    it("surfaces an authorization failure as an error and broadcasts nothing", async () => {
      const ws = mockSocket();
      connectFlip();
      mockFlipActions.executeFlipAction.mockRejectedValueOnce(new Error("Not your turn"));

      await handleMessage(ws, JSON.stringify({ type: "flip_hit" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Not your turn" });
      expect(mockStateBroadcaster.publishGameState).not.toHaveBeenCalled();
    });
  });

  describe("join_game", () => {
    it("joins a game and notifies existing players", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1" });
      const player = makePlayer({ id: "p2", name: "Bob" });
      const players = [makePlayer({ id: "p1" }), player];

      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-2", name: "Bob" });
      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
      mockEngine.joinGame.mockResolvedValue({ game, player, players });
      // #329 — the captain already picked mission 3 before Bob joined.
      mockConnManager.getLobbyConfig.mockReturnValue(3);

      const join = () => handleMessage(ws, JSON.stringify({ type: "join_game", joinCode: "ABC123", playerName: "Bob" }));
      await Promise.all([join(), join()]);

      expect(mockEngine.joinGame).toHaveBeenCalledTimes(1);

      expect(mockEngine.joinGame).toHaveBeenCalledWith("ABC123", "Bob", "prof-2");
      const sent = lastSent(ws) as { type: string; lobbyConfig: unknown };
      expect(sent.type).toBe("joined_game");
      // #329 — a late joiner sees the live pick immediately, not just future changes.
      expect(mockConnManager.getLobbyConfig).toHaveBeenCalledWith("g1");
      expect(sent.lobbyConfig).toBe(3);
      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith(
        "g1",
        expect.objectContaining({ type: "player_joined" }),
        "p2"
      );
    });
  });

  describe("start_game", () => {
    it("starts the game and broadcasts to all players", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "setup" });
      const players = [makePlayer({ id: "p1" }), makePlayer({ id: "p2" })];
      const wires = [makeWire({ playerId: "p1" }), makeWire({ playerId: "p2" })];

      const ws2 = mockSocket();
      const gameSockets = new Map<string, WebSocket>();
      gameSockets.set("p1", ws);
      gameSockets.set("p2", ws2);

      mockConnManager.getConnectionInfo.mockReturnValue({
        playerId: "p1", gameId: "g1", socket: ws,
      });
      mockEngine.startGame.mockResolvedValue({ game, players, wires });
      mockConnManager.getGameSockets.mockReturnValue(gameSockets);

      await handleMessage(ws, JSON.stringify({ type: "start_game" }));

      // Both players should receive game_started
      expect(ws.send).toHaveBeenCalled();
      expect(ws2.send).toHaveBeenCalled();
      // Mission defaults to 1 when not provided
      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p1", 1);
    });

    it("passes selected mission to the engine", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "setup" });
      const players = [makePlayer({ id: "p1" }), makePlayer({ id: "p2" })];
      const wires = [makeWire({ playerId: "p1" }), makeWire({ playerId: "p2" })];

      const gameSockets = new Map<string, WebSocket>();
      gameSockets.set("p1", ws);

      mockConnManager.getConnectionInfo.mockReturnValue({
        playerId: "p1", gameId: "g1", socket: ws,
      });
      mockEngine.startGame.mockResolvedValue({ game, players, wires });
      mockConnManager.getGameSockets.mockReturnValue(gameSockets);

      await handleMessage(ws, JSON.stringify({ type: "start_game", mission: 5 }));

      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p1", 5);
    });

    it("surfaces the #179 mission-locked rejection reason to the client, not a generic Internal error", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.startGame.mockRejectedValue(new Error("Mission is locked"));

      await handleMessage(ws, JSON.stringify({ type: "start_game", mission: 5 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Mission is locked" });
    });
  });

  describe("next_mission", () => {
    it("starts the next mission and broadcasts game state to all players", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "setup", mission: 2 });
      const players = [makePlayer({ id: "p1" }), makePlayer({ id: "p2" })];
      const wires = [makeWire({ playerId: "p1" }), makeWire({ playerId: "p2" })];

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executeNextMission.mockResolvedValue({ game, players, wires });

      await handleMessage(ws, JSON.stringify({ type: "next_mission", mission: 2 }));

      expect(mockEngine.executeNextMission).toHaveBeenCalledWith("g1", "p1", 2);
      expect(mockStateBroadcaster.publishGameState).toHaveBeenCalledWith("g1", game);
    });

    it("rejects a missing mission as an invalid message (no captain-only/won-lost guard reached)", async () => {
      const ws = mockSocket();
      await handleMessage(ws, JSON.stringify({ type: "next_mission" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.executeNextMission).not.toHaveBeenCalled();
    });

    it("surfaces the captain-only rejection reason to the client, not a generic Internal error", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.executeNextMission.mockRejectedValue(new Error("Only the captain can start the next mission"));

      await handleMessage(ws, JSON.stringify({ type: "next_mission", mission: 2 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Only the captain can start the next mission" });
    });

    it("surfaces the #179 mission-locked rejection reason to the client, not a generic Internal error", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executeNextMission.mockRejectedValue(new Error("Mission is locked"));

      await handleMessage(ws, JSON.stringify({ type: "next_mission", mission: 5 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Mission is locked" });
    });
  });

  describe("propose_dual_cut", () => {
    it("sends dual_cut_proposed broadcast with guess to all players", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "active", pendingDualCutWireId: "w1", pendingDualCutProposerId: "p1", pendingDualCutGuessedValue: "5" });
      const wire = makeWire({ id: "w1", gameId: "g1", playerId: "p2", rackPosition: 2 });
      const targetPlayer = makePlayer({ id: "p2", gameId: "g1" });

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executeProposeDualCut.mockResolvedValue({ game, wire, targetPlayer });

      await handleMessage(ws, JSON.stringify({ type: "propose_dual_cut", targetWireId: "w1", guessedValue: "5" }));

      expect(mockEngine.executeProposeDualCut).toHaveBeenCalledWith("g1", "p1", "w1", "5");
      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith(
        "g1",
        expect.objectContaining({ type: "dual_cut_proposed", guessedValue: "5" }),
      );
    });
  });

  describe("respond_dual_cut", () => {
    it("phase=completing: reveals wire, broadcasts dual_cut_correct", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "active" });
      const revealedWire = makeWire({ id: "w1", status: "revealed", color: "blue", rackPosition: 3 });
      const players = [makePlayer({ id: "p1" }), makePlayer({ id: "p2" })];
      const gameSockets = new Map<string, WebSocket>();
      gameSockets.set("p1", ws);

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.executeRespondDualCut.mockResolvedValue({ phase: "completing", game, updatedWires: [revealedWire] });
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockConnManager.getGameSockets.mockReturnValue(gameSockets);
      mockGamesDb.getGameById.mockResolvedValue(game);

      await handleMessage(ws, JSON.stringify({ type: "respond_dual_cut", accepted: true }));

      expect(mockEngine.executeRespondDualCut).toHaveBeenCalledWith("g1", "p2", true);
      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith(
        "g1",
        expect.objectContaining({ type: "dual_cut_correct" }),
      );
    });

    it("phase=fail: broadcasts turn_result fail", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "active" });
      const turn = makeTurn({ result: "fail" });
      const players = [makePlayer({ id: "p1" }), makePlayer({ id: "p2" })];
      const gameSockets = new Map<string, WebSocket>();
      gameSockets.set("p2", ws);

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.executeRespondDualCut.mockResolvedValue({ phase: "fail", turn, game, updatedWires: [] });
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockConnManager.getGameSockets.mockReturnValue(gameSockets);
      mockGamesDb.getGameById.mockResolvedValue(game);

      await handleMessage(ws, JSON.stringify({ type: "respond_dual_cut", accepted: false }));

      const sent = lastSent(ws) as { type: string };
      expect(sent.type).toBe("turn_result");
    });
  });

  describe("complete_dual_cut", () => {
    it("cuts both wires and broadcasts turn_result", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "active" });
      const turn = makeTurn({ result: "success" });
      const updatedWires = [makeWire({ status: "cut" }), makeWire({ status: "cut" })];
      const players = [makePlayer({ id: "p1" }), makePlayer({ id: "p2" })];
      const gameSockets = new Map<string, WebSocket>();
      gameSockets.set("p1", ws);

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executeCompleteDualCut.mockResolvedValue({ turn, game, updatedWires });
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockConnManager.getGameSockets.mockReturnValue(gameSockets);
      mockGamesDb.getGameById.mockResolvedValue(game);

      await handleMessage(ws, JSON.stringify({ type: "complete_dual_cut", ownWireId: "w2" }));

      expect(mockEngine.executeCompleteDualCut).toHaveBeenCalledWith("g1", "p1", "w2");
      const sent = lastSent(ws) as { type: string };
      expect(sent.type).toBe("turn_result");
    });
  });

  describe("solo_cut state publication", () => {
    afterEach(() => {
      mockStateBroadcaster.publishGameState.mockReset();
    });

    it.each(["active", "won"] as const)(
      "publishes the refreshed %s game once after turn results and before game_over",
      async (status) => {
        // Given a legal solo cut that either continues play or wins the game.
        const ws = mockSocket();
        const otherWs = mockSocket();
        const game = makeGame({ id: "g1", status });
        const turn = makeTurn({ gameId: "g1", playerId: "p1", actionType: "solo_cut", result: "success" });
        const updatedWires = [makeWire({ gameId: "g1", playerId: "p1", value: "3", status: "cut" })];
        const events: string[] = [];
        vi.mocked(ws.send).mockImplementationOnce(() => { events.push("turn_result:p1"); });
        vi.mocked(otherWs.send).mockImplementationOnce(() => { events.push("turn_result:p2"); });
        mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
        mockConnManager.getGameSockets.mockReturnValue(new Map([["p1", ws], ["p2", otherWs]]));
        mockEngine.executeSoloCut.mockResolvedValue({ turn, game, updatedWires });
        mockStateBroadcaster.publishGameState.mockImplementationOnce(async () => {
          events.push("publishGameState");
          await Promise.resolve();
          events.push("game state published");
        });
        if (status === "won") {
          mockConnManager.broadcastToGame.mockImplementationOnce(() => { events.push("game_over"); });
        }

        // When the connected player cuts the number.
        await handleMessage(ws, JSON.stringify({ type: "solo_cut", wireValue: "3" }));

        // Then both players receive the turn before the refreshed state is published,
        // and any game_over waits for publication to finish.
        expect(mockEngine.executeSoloCut).toHaveBeenCalledWith("g1", "p1", "3");
        expect(lastSent(ws)).toEqual({ type: "turn_result", turn, game, updatedWires });
        expect(lastSent(otherWs)).toEqual({ type: "turn_result", turn, game, updatedWires });
        expect(mockStateBroadcaster.publishGameState).toHaveBeenCalledExactlyOnceWith("g1", game);
        expect(events).toEqual([
          "turn_result:p1", "turn_result:p2", "publishGameState", "game state published",
          ...(status === "won" ? ["game_over"] : []),
        ]);
        if (status === "won") {
          expect(mockConnManager.broadcastToGame).toHaveBeenCalledExactlyOnceWith("g1", {
            type: "game_over", result: "won", reason: "All wires cut!",
          });
        } else {
          expect(mockConnManager.broadcastToGame).not.toHaveBeenCalled();
        }
      },
    );

    it("publishes nothing when the solo cut is refused", async () => {
      // Given a player who cannot legally solo cut this number.
      const ws = mockSocket();
      const reason = "You must hold all remaining uncut wires of that number to solo cut it";
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executeSoloCut.mockRejectedValue(new Error(reason));

      // When they request the cut.
      await handleMessage(ws, JSON.stringify({ type: "solo_cut", wireValue: "3" }));

      // Then only the refusal is sent; no turn, state, or game_over is published.
      expect(lastSent(ws)).toEqual({ type: "error", message: reason });
      expect(mockStateBroadcaster.publishGameState).not.toHaveBeenCalled();
      expect(mockConnManager.getGameSockets).not.toHaveBeenCalled();
      expect(mockConnManager.broadcastToGame).not.toHaveBeenCalled();
    });
  });

  describe("reveal_reds", () => {
    it("reveals red wires and broadcasts turn_result with per-player wire views", async () => {
      const ws = mockSocket();
      const otherWs = mockSocket();
      const game = makeGame({ id: "g1", status: "active" });
      const turn = makeTurn({ actionType: "reveal_reds", result: "success" });
      const updatedWires = [
        makeWire({ id: "w1", color: "red", status: "revealed", rackPosition: 1 }),
        makeWire({ id: "w2", color: "red", status: "revealed", rackPosition: 2 }),
      ];
      const gameSockets = new Map<string, WebSocket>();
      gameSockets.set("p1", ws);
      gameSockets.set("p2", otherWs);

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executeRevealReds.mockResolvedValue({ turn, game, updatedWires });
      mockConnManager.getGameSockets.mockReturnValue(gameSockets);

      await handleMessage(ws, JSON.stringify({ type: "reveal_reds" }));

      expect(mockEngine.executeRevealReds).toHaveBeenCalledWith("g1", "p1");
      expect(lastSent(ws)).toEqual({ type: "turn_result", turn, game, updatedWires });
      expect(lastSent(otherWs)).toEqual({ type: "turn_result", turn, game, updatedWires });
    });

    it("propagates engine errors as an error message instead of broadcasting", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executeRevealReds.mockRejectedValue(new Error("Not your turn"));

      await handleMessage(ws, JSON.stringify({ type: "reveal_reds" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Not your turn" });
      expect(mockConnManager.getGameSockets).not.toHaveBeenCalled();
    });
  });

  describe("place_info_token", () => {
    it("places an info token and broadcasts game state to all players", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "setup" });
      const players = [makePlayer({ id: "p1" }), makePlayer({ id: "p2" })];

      mockConnManager.getConnectionInfo.mockReturnValue({
        playerId: "p1", gameId: "g1", socket: ws,
      });
      mockEngine.executePlaceInfoToken.mockResolvedValue({ infoToken: { id: "t1", gameId: "g1", wireId: "w1", value: "3", placedAt: "" } });
      mockGamesDb.getGameById.mockResolvedValue(game);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);

      await handleMessage(ws, JSON.stringify({ type: "place_info_token", wireId: "w1" }));

      expect(mockEngine.executePlaceInfoToken).toHaveBeenCalledWith("g1", "p1", "w1");
      expect(mockStateBroadcaster.publishGameState).toHaveBeenCalledWith("g1");
    });

    it("surfaces the #191 non-blue-wire rejection reason to the client, not a generic Internal error", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executePlaceInfoToken.mockRejectedValue(new Error("Opening info token must be placed on a blue wire"));

      await handleMessage(ws, JSON.stringify({ type: "place_info_token", wireId: "w1" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Opening info token must be placed on a blue wire" });
    });
  });

  describe("double_detector", () => {
    it("sends the requester a full result and broadcasts a detail-free result to others", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", status: "active" });
      const turn = makeTurn({ actionType: "double_detector", result: "success" });

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.executeDoubleDetector.mockResolvedValue({ turn, game });

      await handleMessage(ws, JSON.stringify({ type: "double_detector", targetWireId: "w1", targetWireId2: "w2" }));

      expect(mockEngine.executeDoubleDetector).toHaveBeenCalledWith("g1", "p1", "w1", "w2");
      expect(lastSent(ws)).toEqual({ type: "turn_result", turn, game, updatedWires: [] });
      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith(
        "g1",
        expect.objectContaining({ type: "turn_result", turn: { ...turn, result: null }, game, updatedWires: [] }),
        "p1",
      );
    });
  });

  describe("player_ready", () => {
    it("marks player ready and broadcasts players_updated to all players", async () => {
      const ws = mockSocket();
      const players = [makePlayer({ id: "p1", ready: true }), makePlayer({ id: "p2" })];

      mockConnManager.getConnectionInfo.mockReturnValue({
        playerId: "p1", gameId: "g1", socket: ws,
      });
      mockEngine.executePlayerReady.mockResolvedValue({ players });

      await handleMessage(ws, JSON.stringify({ type: "player_ready" }));

      expect(mockEngine.executePlayerReady).toHaveBeenCalledWith("g1", "p1");
      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith(
        "g1",
        expect.objectContaining({ type: "players_updated", players }),
      );
    });
  });

  describe("leave_game (#431)", () => {
    it("rejects when there is no connection info, without a 500 (not-in-a-room / double leave)", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue(undefined);

      await handleMessage(ws, JSON.stringify({ type: "leave_game" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Not connected to a game" });
      expect(mockEngine.leaveGame).not.toHaveBeenCalled();
    });

    it("keeps the sender registered when departure rolls back", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockRejectedValueOnce(new Error("score failed"));
      await handleMessage(ws, JSON.stringify({ type: "leave_game" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Internal error" });
      expect(mockConnManager.removeConnection).not.toHaveBeenCalled();
      expect(mockConnManager.broadcastToGame).not.toHaveBeenCalled();
    });

    it("deregisters the leaving socket once the leave has committed", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({ outcome: "noop" });

      await handleMessage(ws, JSON.stringify({ type: "leave_game" }));

      expect(mockConnManager.removeConnection).toHaveBeenCalledWith(ws);
      expect(mockEngine.leaveGame).toHaveBeenCalledWith("g1", "p1");
      expect(mockEngine.leaveGame).toHaveBeenCalledBefore(mockConnManager.removeConnection);
    });

    it("#446 — cancels any still-armed disconnect grace timer for this player: a deliberate leave always supersedes it", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({ outcome: "noop" });

      await handleMessage(ws, JSON.stringify({ type: "leave_game" }));

      expect(mockConnManager.cancelPendingLeave).toHaveBeenCalledWith("p1");
    });

    it("does nothing further when the engine reports noop", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({ outcome: "noop" });

      await handleMessage(ws, JSON.stringify({ type: "leave_game" }));

      expect(mockConnManager.broadcastToGame).not.toHaveBeenCalled();
      expect(mockStateBroadcaster.publishGameState).not.toHaveBeenCalled();
    });

    it("host leaving broadcasts room_closed and deregisters every remaining socket", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "host", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({ outcome: "room_closed", reason: "The host left. The room has been closed." });

      const remaining1 = mockSocket();
      const remaining2 = mockSocket();
      const remainingSockets = new Map<string, WebSocket>();
      remainingSockets.set("p2", remaining1);
      remainingSockets.set("p3", remaining2);
      mockConnManager.getGameSockets.mockReturnValue(remainingSockets);

      await handleMessage(ws, JSON.stringify({ type: "leave_game" }));

      expect(lastSent(remaining1)).toEqual({ type: "room_closed", reason: "The host left. The room has been closed." });
      expect(lastSent(remaining2)).toEqual(lastSent(remaining1));
      expect(mockStateBroadcaster.clearRoomTimers).toHaveBeenCalledWith("g1");
      expect(mockConnManager.removeConnection).toHaveBeenCalledWith(remaining1);
      expect(mockConnManager.removeConnection).toHaveBeenCalledWith(remaining2);
      // No game_state push for a torn-down room.
      expect(mockStateBroadcaster.publishGameState).not.toHaveBeenCalled();
      // #329 — the room no longer exists; nothing left to preview a config for.
      expect(mockConnManager.clearLobbyConfig).toHaveBeenCalledWith("g1");
    });

    it("non-host leaving broadcasts a player_left notice naming who left, then game_state", async () => {
      const ws = mockSocket();
      const leftPlayer = makePlayer({ id: "p2", name: "Bob" });
      const remainingPlayers = [makePlayer({ id: "p1", name: "Alice" })];
      const game = makeGame({ id: "g1" });

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({
        outcome: "left",
        leftPlayer,
        players: remainingPlayers,
        gameEnded: false,
      });
      mockGamesDb.getGameById.mockResolvedValue(game);

      await handleMessage(ws, JSON.stringify({ type: "leave_game" }));

      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith("g1", {
        type: "player_left",
        playerId: "p2",
        playerName: "Bob",
        gameEnded: false,
      });
      expect(mockStateBroadcaster.publishGameState).toHaveBeenCalledWith("g1");
    });

    // #432 — a non-host mid-game leave that a per-game dispatch point (Wire
    // Game today) decides ends the mission. gameEnded rides the same
    // player_left notice, not a separate message type — see its doc
    // comment in shared/src/types.ts for why.
    it("#432 — a non-host mid-game leave that ends the mission sets gameEnded on the player_left notice", async () => {
      const ws = mockSocket();
      const leftPlayer = makePlayer({ id: "p2", name: "Bob" });
      const remainingPlayers = [makePlayer({ id: "p1", name: "Alice" })];
      const resetGame = makeGame({ id: "g1", status: "waiting" });

      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({
        outcome: "left",
        leftPlayer,
        players: remainingPlayers,
        gameEnded: true,
      });
      mockGamesDb.getGameById.mockResolvedValue(resetGame);

      await handleMessage(ws, JSON.stringify({ type: "leave_game" }));

      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith("g1", {
        type: "player_left",
        playerId: "p2",
        playerName: "Bob",
        gameEnded: true,
      });
      // The reset-to-waiting game_state still follows — remaining clients'
      // Lobby view (once #454 lands) comes from this broadcast, same path
      // as any other game_state push, not a separate mechanism.
      expect(mockStateBroadcaster.publishGameState).toHaveBeenCalledWith("g1");
    });
  });

  describe("update_player_count (#438)", () => {
    it("rejects a non-numeric maxPlayers without reaching the engine", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "update_player_count", maxPlayers: "4" }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.updatePlayerCount).not.toHaveBeenCalled();
    });

    it("rejects a non-integer maxPlayers without reaching the engine", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      await handleMessage(ws, JSON.stringify({ type: "update_player_count", maxPlayers: 2.5 }));
      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.updatePlayerCount).not.toHaveBeenCalled();
    });

    it("rejects when there is no connection info", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue(undefined);

      await handleMessage(ws, JSON.stringify({ type: "update_player_count", maxPlayers: 4 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Not connected to a game" });
      expect(mockEngine.updatePlayerCount).not.toHaveBeenCalled();
    });

    it("calls the engine with the connection's gameId/playerId and the requested count", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", maxPlayers: 4 });
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "host", gameId: "g1", socket: ws });
      mockEngine.updatePlayerCount.mockResolvedValue({ game });

      await handleMessage(ws, JSON.stringify({ type: "update_player_count", maxPlayers: 4 }));

      expect(mockEngine.updatePlayerCount).toHaveBeenCalledWith("g1", "host", 4);
    });

    // The whole point: every player in the lobby sees the change without a
    // refresh, via the same broadcast path every other lobby mutation uses.
    it("broadcasts the updated game state on success", async () => {
      const ws = mockSocket();
      const game = makeGame({ id: "g1", maxPlayers: 4 });
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "host", gameId: "g1", socket: ws });
      mockEngine.updatePlayerCount.mockResolvedValue({ game });

      await handleMessage(ws, JSON.stringify({ type: "update_player_count", maxPlayers: 4 }));

      expect(mockStateBroadcaster.publishGameState).toHaveBeenCalledWith("g1", game);
    });

    // Every engine rejection (#438's gates) must reach the requesting
    // client verbatim, not as a generic "Internal error" — the UI has to
    // be able to say WHY.
    it.each([
      "Only the host can change the player count",
      "Player count can only change in the lobby",
      "Player count is locked once everyone is ready",
      "Invalid player count",
      "Cannot lower below the players already in the lobby",
    ])("surfaces the engine's rejection reason verbatim: %s", async (reason) => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.updatePlayerCount.mockRejectedValue(new Error(reason));

      await handleMessage(ws, JSON.stringify({ type: "update_player_count", maxPlayers: 3 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: reason });
    });
  });

  describe("update_lobby_config (#329)", () => {
    it("rejects when there is no connection info", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue(undefined);

      await handleMessage(ws, JSON.stringify({ type: "update_lobby_config", config: 3 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Not connected to a game" });
      expect(mockEngine.assertCanUpdateLobbyConfig).not.toHaveBeenCalled();
    });

    // Basic-shape validation (this couldn't be a LobbyConfigValue at all)
    // lives in validateMessage, same split update_player_count uses
    // between shape there and business rules in the handler/engine —
    // reaches "Invalid message format", not a bespoke error, and never
    // reaches the engine.
    it.each([
      ["a string", "not-a-mission"],
      ["an array", [1, 2, 3]],
      ["null", null],
    ])("rejects %s config without reaching the engine", async (_label, config) => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "host", gameId: "g1", socket: ws });

      await handleMessage(ws, JSON.stringify({ type: "update_lobby_config", config }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
      expect(mockEngine.assertCanUpdateLobbyConfig).not.toHaveBeenCalled();
      expect(mockConnManager.setLobbyConfig).not.toHaveBeenCalled();
    });

    it("accepts a bare number (Wire Game's mission shape)", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "host", gameId: "g1", socket: ws });

      await handleMessage(ws, JSON.stringify({ type: "update_lobby_config", config: 4 }));

      expect(mockEngine.assertCanUpdateLobbyConfig).toHaveBeenCalledWith("g1", "host");
      expect(mockConnManager.setLobbyConfig).toHaveBeenCalledWith("g1", 4);
    });

    it("accepts a plain object (a future game's multi-field config shape)", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "host", gameId: "g1", socket: ws });

      await handleMessage(ws, JSON.stringify({ type: "update_lobby_config", config: { difficulty: "hard" } }));

      expect(mockConnManager.setLobbyConfig).toHaveBeenCalledWith("g1", { difficulty: "hard" });
    });

    it("broadcasts lobby_config_updated to the whole room on success", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "host", gameId: "g1", socket: ws });

      await handleMessage(ws, JSON.stringify({ type: "update_lobby_config", config: 2 }));

      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith("g1", { type: "lobby_config_updated", config: 2 });
    });

    // Every engine rejection must reach the requesting client verbatim —
    // the UI has to be able to say WHY, same standard as update_player_count.
    it.each([
      "Only the captain can change the game config",
      "Game config can only change in the lobby",
      "Game not found",
    ])("surfaces the engine's rejection reason verbatim: %s", async (reason) => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.assertCanUpdateLobbyConfig.mockRejectedValue(new Error(reason));

      await handleMessage(ws, JSON.stringify({ type: "update_lobby_config", config: 3 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: reason });
      expect(mockConnManager.setLobbyConfig).not.toHaveBeenCalled();
      expect(mockConnManager.broadcastToGame).not.toHaveBeenCalled();
    });
  });

  describe("disconnect handling (#431/#446 — arms a deferred leave, doesn't leave immediately)", () => {
    // Grabs the onFire callback handleDisconnect armed via
    // connManager.schedulePendingLeave, i.e. what runs once the grace
    // window elapses with no reconnect. schedulePendingLeave is mocked, so
    // nothing runs on its own — the test drives the timer explicitly.
    function firedCallback(): () => Promise<void> {
      const call = mockConnManager.schedulePendingLeave.mock.calls[0];
      return call[2] as () => Promise<void>;
    }

    it("removes the connection and arms nothing when there was no connection info", () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue(undefined);

      handleDisconnect(ws);

      expect(mockConnManager.removeConnection).toHaveBeenCalledWith(ws);
      expect(mockConnManager.schedulePendingLeave).not.toHaveBeenCalled();
    });

    it("arms a deferred leave for DISCONNECT_GRACE_MS rather than leaving immediately", () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });

      handleDisconnect(ws);

      expect(mockConnManager.removeConnection).toHaveBeenCalledWith(ws);
      expect(mockConnManager.schedulePendingLeave).toHaveBeenCalledWith(
        "p1",
        DISCONNECT_GRACE_MS,
        expect.any(Function),
        expect.objectContaining({ socket: ws }),
      );
      // Not performed yet — that's the whole point of the window.
      expect(mockEngine.leaveGame).not.toHaveBeenCalled();
    });

    // #448 — purely informational, so other clients can show a "give them
    // a moment" indicator rather than nothing while the grace window is
    // still running.
    it("broadcasts player_reconnecting to the game when the grace timer arms", () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });

      handleDisconnect(ws);

      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith("g1", {
        type: "player_reconnecting",
        playerId: "p1",
      });
    });

    it("does not broadcast player_reconnecting for the #462 dev-seat-switch exemption", () => {
      process.env.ENABLE_DEV_SEED = "true";
      process.env.NODE_ENV = "development";
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });

      handleDisconnect(ws, DEV_SEAT_SWITCH_CLOSE_CODE);

      expect(mockConnManager.broadcastToGame).not.toHaveBeenCalled();
      delete process.env.ENABLE_DEV_SEED;
      delete process.env.NODE_ENV;
    });

    // #462 — a DevPanel seat switch closes the old seat's socket with
    // DEV_SEAT_SWITCH_CLOSE_CODE right before opening a new one for a
    // different seat: the old seat is parked, not leaving. Arming the
    // normal grace timer for it silently dropped a seat left parked for
    // more than DISCONNECT_GRACE_MS during a longer manual multi-seat
    // session, with no leave_game ever sent — the root cause behind an
    // apparent data-loss report on #460's below-floor Flip path.
    describe("#462 — a DevPanel-initiated seat switch is exempt from the grace timer, dev-only", () => {
      const originalEnableDevSeed = process.env.ENABLE_DEV_SEED;
      const originalNodeEnv = process.env.NODE_ENV;

      afterEach(() => {
        if (originalEnableDevSeed === undefined) delete process.env.ENABLE_DEV_SEED;
        else process.env.ENABLE_DEV_SEED = originalEnableDevSeed;
        process.env.NODE_ENV = originalNodeEnv;
      });

      it("does not arm a grace timer for the dev-seat-switch close code when ENABLE_DEV_SEED is true", () => {
        process.env.ENABLE_DEV_SEED = "true";
        process.env.NODE_ENV = "development";
        const ws = mockSocket();
        mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });

        handleDisconnect(ws, DEV_SEAT_SWITCH_CLOSE_CODE);

        expect(mockConnManager.removeConnection).toHaveBeenCalledWith(ws);
        expect(mockConnManager.schedulePendingLeave).not.toHaveBeenCalled();
      });

      it("still arms the grace timer for the dev-seat-switch close code when ENABLE_DEV_SEED is unset — dev tooling gate, not a bare code check", () => {
        delete process.env.ENABLE_DEV_SEED;
        const ws = mockSocket();
        mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });

        handleDisconnect(ws, DEV_SEAT_SWITCH_CLOSE_CODE);

        expect(mockConnManager.schedulePendingLeave).toHaveBeenCalledWith(
          "p1",
          DISCONNECT_GRACE_MS,
          expect.any(Function),
          expect.objectContaining({ socket: ws }),
        );
      });

      it("still arms the grace timer for the dev-seat-switch close code when NODE_ENV is production, even with ENABLE_DEV_SEED true — production behavior must not change", () => {
        process.env.ENABLE_DEV_SEED = "true";
        process.env.NODE_ENV = "production";
        const ws = mockSocket();
        mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });

        handleDisconnect(ws, DEV_SEAT_SWITCH_CLOSE_CODE);

        expect(mockConnManager.schedulePendingLeave).toHaveBeenCalledWith(
          "p1",
          DISCONNECT_GRACE_MS,
          expect.any(Function),
          expect.objectContaining({ socket: ws }),
        );
      });

      it("a genuine disconnect (no close code) still arms the grace timer exactly as before, even with ENABLE_DEV_SEED true — a real drop during dev testing keeps its safety net", () => {
        process.env.ENABLE_DEV_SEED = "true";
        process.env.NODE_ENV = "development";
        const ws = mockSocket();
        mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });

        handleDisconnect(ws);

        expect(mockConnManager.schedulePendingLeave).toHaveBeenCalledWith(
          "p1",
          DISCONNECT_GRACE_MS,
          expect.any(Function),
          expect.objectContaining({ socket: ws }),
        );
      });
    });

    it("a host's grace window elapsing (no reconnect) produces the identical room_closed outcome as leave_game", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "host", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({ outcome: "room_closed", reason: "The host left. The room has been closed." });
      const guest = mockSocket();
      mockConnManager.getGameSockets.mockReturnValue(new Map([["p2", guest]]));

      handleDisconnect(ws);
      await firedCallback()();

      expect(mockEngine.leaveGame).toHaveBeenCalledWith("g1", "host");
      expect(lastSent(guest)).toEqual({ type: "room_closed", reason: "The host left. The room has been closed." });
      expect(mockConnManager.removeConnection).toHaveBeenCalledWith(guest);
    });

    it("a non-host's grace window elapsing (no reconnect) produces the identical player_left outcome as leave_game", async () => {
      const ws = mockSocket();
      const leftPlayer = makePlayer({ id: "p2", name: "Bob" });
      const remainingPlayers = [makePlayer({ id: "p1" })];
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({ outcome: "left", leftPlayer, players: remainingPlayers, gameEnded: false });
      mockGamesDb.getGameById.mockResolvedValue(makeGame({ id: "g1" }));

      handleDisconnect(ws);
      await firedCallback()();

      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith(
        "g1",
        expect.objectContaining({ type: "player_left", playerId: "p2" }),
      );
    });

    // #432 — the engine dispatch point that ends a mid-game Wire mission
    // doesn't distinguish an explicit leave_game from a disconnect that
    // outlasts the grace window; both funnel through the same
    // performLeave/engine.leaveGame path (see handleDisconnect's doc
    // comment). This is the "minus the warning" half of #432's AC — the
    // client can't show a warning to a socket that's already gone, but
    // everyone still connected must get the identical gameEnded notice a
    // deliberate leave produces.
    it("#432 — a non-host disconnect mid-game that ends the mission produces the identical gameEnded notice as a deliberate leave", async () => {
      const ws = mockSocket();
      const leftPlayer = makePlayer({ id: "p2", name: "Bob" });
      const remainingPlayers = [makePlayer({ id: "p1" })];
      const resetGame = makeGame({ id: "g1", status: "waiting" });
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p2", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockResolvedValue({
        outcome: "left",
        leftPlayer,
        players: remainingPlayers,
        gameEnded: true,
      });
      mockGamesDb.getGameById.mockResolvedValue(resetGame);

      handleDisconnect(ws);
      await firedCallback()();

      expect(mockConnManager.broadcastToGame).toHaveBeenCalledWith("g1", {
        type: "player_left",
        playerId: "p2",
        playerName: "Bob",
        gameEnded: true,
      });
      expect(mockStateBroadcaster.publishGameState).toHaveBeenCalledWith("g1");
    });

    it("never throws even if the engine call fails once the window elapses — the socket is already closing", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ playerId: "p1", gameId: "g1", socket: ws });
      mockEngine.leaveGame.mockRejectedValue(new Error("DB timeout: leaveGame"));

      handleDisconnect(ws);

      await expect(firedCallback()()).resolves.toBeUndefined();
    });
  });

  describe("complete_setup (retired)", () => {
    it("is no longer a recognized message and yields an invalid-format error", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({
        playerId: "p1", gameId: "g1", socket: ws,
      });

      await handleMessage(ws, JSON.stringify({ type: "complete_setup" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Invalid message format" });
    });
  });

  describe("error handling", () => {
    it("sends safe error messages for known game errors", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      mockEngine.createGame.mockRejectedValue(new Error("Game not found"));

      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "wire-game", maxPlayers: 4 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Game not found" });
    });

    it("sends 'Internal error' for unexpected errors", async () => {
      const ws = mockSocket();
      mockConnManager.getAuthenticatedUser.mockReturnValue({ profileId: "prof-1", name: "Alice" });
      mockEngine.createGame.mockRejectedValue(new Error("DB connection failed"));

      await handleMessage(ws, JSON.stringify({ type: "create_game", playerName: "Alice", gameType: "wire-game", maxPlayers: 4 }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Internal error" });
    });

    it("sends 'Not connected to a game' when no connection info for start_game", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue(undefined);

      await handleMessage(ws, JSON.stringify({ type: "start_game" }));

      expect(lastSent(ws)).toEqual({ type: "error", message: "Not connected to a game" });
    });

    it("sends the solo-cut legality rejection reason to the client, not a generic Internal error (#150/#161)", async () => {
      const ws = mockSocket();
      mockConnManager.getConnectionInfo.mockReturnValue({ gameId: "g1", playerId: "p1" });
      mockEngine.executeSoloCut.mockRejectedValue(
        new Error("You must hold all remaining uncut wires of that number to solo cut it")
      );

      await handleMessage(ws, JSON.stringify({ type: "solo_cut", wireValue: "3" }));

      expect(lastSent(ws)).toEqual({
        type: "error",
        message: "You must hold all remaining uncut wires of that number to solo cut it",
      });
    });
  });
});
