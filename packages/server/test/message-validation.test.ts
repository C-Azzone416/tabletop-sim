import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { makeGame, makePlayer } from "./fixtures.js";

// What each client message must look like, and that nothing beyond its named
// fields gets past the boundary. The engine is mocked, so its arguments are
// exactly what survived validation.
vi.mock("../src/engine/game-engine.js", () => ({
  startGame: vi.fn(),
  executePlaceInfoToken: vi.fn(),
  executeProposeDualCut: vi.fn(),
  executeRespondDualCut: vi.fn(),
  executeCompleteDualCut: vi.fn(),
  executeSoloCut: vi.fn(),
  executeDoubleDetector: vi.fn(),
  executeNextMission: vi.fn(),
  updatePlayerCount: vi.fn(),
}));
vi.mock("../src/db/games.js", () => ({ getGameById: vi.fn() }));
vi.mock("../src/ws/state-broadcaster.js", () => ({
  publishGameState: vi.fn(),
  clearRoomTimers: vi.fn(),
  buildPlayerView: vi.fn((wires) => wires),
}));
vi.mock("../src/ws/flip-actions.js", () => ({ executeFlipAction: vi.fn() }));

import * as engine from "../src/engine/game-engine.js";
import * as gamesDb from "../src/db/games.js";
import { executeFlipAction } from "../src/ws/flip-actions.js";
import { registerConnection } from "../src/ws/connection-manager.js";
import { handleMessage } from "../src/ws/message-handler.js";

const REJECTED = { type: "error", message: "Invalid message format" };

let socket: WebSocket;
let sent: unknown[];
const send = async (message: unknown) => {
  sent = [];
  await handleMessage(socket, JSON.stringify(message));
};

describe("client message validation", () => {
  beforeEach(() => {
    sent = [];
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    socket = { readyState: 1, send: (data: string) => sent.push(JSON.parse(data)), close: vi.fn() } as unknown as WebSocket;
    registerConnection(socket, "p1", "g1");
    vi.mocked(gamesDb.getGameById).mockResolvedValue(makeGame({ id: "g1", gameType: "flip" }));
  });

  const stringMessages = [
    ["place_info_token", ["wireId"], () => engine.executePlaceInfoToken],
    ["propose_dual_cut", ["targetWireId", "guessedValue"], () => engine.executeProposeDualCut],
    ["complete_dual_cut", ["ownWireId"], () => engine.executeCompleteDualCut],
    ["solo_cut", ["wireValue"], () => engine.executeSoloCut],
    ["double_detector", ["targetWireId", "targetWireId2"], () => engine.executeDoubleDetector],
  ] as const;

  describe.each(stringMessages)("%s", (type, fields, action) => {
    const valid = Object.fromEntries(fields.map((field) => [field, `value of ${field}`]));

    it("Given every field, When sent, Then the engine gets the seat and those values in order", async () => {
      await send({ type, ...valid });

      expect(action()).toHaveBeenCalledExactlyOnceWith("g1", "p1", ...fields.map((field) => valid[field]));
      expect(sent).not.toContainEqual(REJECTED);
    });

    it.each(fields.flatMap((field) => [undefined, null, "", 7, {}, ["x"]].map((bad) => [field, bad] as const)))(
      "Given %s is %j, When sent, Then it is refused and the engine is not called",
      async (field, bad) => {
        await send({ type, ...valid, [field]: bad });

        expect(sent).toEqual([REJECTED]);
        expect(action()).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    ["flip_start_round", "start-round"],
    ["flip_hit", "hit"],
    ["flip_freeze", "freeze"],
  ])("Given %s claims another seat, When sent, Then only the connection's own seat acts", async (type, kind) => {
    await send({ type, playerId: "p2", connectionPlayerId: "p2", decisionId: "d1" });

    expect(executeFlipAction).toHaveBeenCalledExactlyOnceWith("g1", "p1", { kind, decisionId: "d1" });
  });

  it.each([
    ["flip_choose_freeze_target", "choose-freeze-target"],
    ["flip_choose_flip3_target", "choose-flip3-target"],
  ])("Given %s names a target, When sent, Then the target and decision reach the action", async (type, kind) => {
    await send({ type, targetPlayerId: "p3", decisionId: "d1" });
    expect(executeFlipAction).toHaveBeenCalledExactlyOnceWith("g1", "p1", { kind, targetPlayerId: "p3", decisionId: "d1" });

    await send({ type, decisionId: "d1" });
    expect(sent).toEqual([REJECTED]);
  });

  it("Given a decision ID at and past the length limit, When sent, Then only the longer one is refused", async () => {
    await send({ type: "flip_hit", decisionId: "x".repeat(256) });
    expect(executeFlipAction).toHaveBeenCalledOnce();

    await send({ type: "flip_hit", decisionId: "x".repeat(257) });
    expect(sent).toEqual([REJECTED]);
    await send({ type: "flip_hit", decisionId: "" });
    expect(sent).toEqual([REJECTED]);
    expect(executeFlipAction).toHaveBeenCalledOnce();
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "", 0, null, ["solo_cut"]])(
    "Given the type is %j, When sent, Then it is refused",
    async (type) => {
      await handleMessage(socket, `{"type":${JSON.stringify(type)},"wireValue":"1"}`);

      expect(sent).toEqual([REJECTED]);
    },
  );

  it.each([[1, true], [8, true], [0, false], [9, false], [-1, false], [1.5, false], ["1", false], [null, false]])(
    "Given next_mission asks for %j, When sent, Then accepted is %s",
    async (mission, accepted) => {
      vi.mocked(engine.executeNextMission).mockResolvedValue({ game: makeGame(), players: [makePlayer()], wires: [], candidates: [] });
      await send({ type: "next_mission", mission });

      expect(engine.executeNextMission).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(sent).toEqual(accepted ? [] : [REJECTED]);
    },
  );

  it.each([[1, true], [5, true], [0, false], [-3, false], [2.5, false], ["4", false], [undefined, false]])(
    "Given update_player_count asks for %j, When sent, Then accepted is %s",
    async (maxPlayers, accepted) => {
      vi.mocked(engine.updatePlayerCount).mockResolvedValue({ game: makeGame() });
      await send({ type: "update_player_count", maxPlayers });

      expect(engine.updatePlayerCount).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(sent).toEqual(accepted ? [] : [REJECTED]);
    },
  );

  it("Given start_game without a mission in a wire room, When sent, Then mission 1 starts", async () => {
    vi.mocked(gamesDb.getGameById).mockResolvedValue(makeGame({ id: "g1" }));
    vi.mocked(engine.startGame).mockResolvedValue({ game: makeGame(), players: [], wires: [], candidates: [] });
    await send({ type: "start_game" });

    expect(engine.startGame).toHaveBeenCalledExactlyOnceWith("g1", "p1", 1);
  });
});
