import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { buildFlipGameState, flipCards, type FlipGameState } from "@tabletop/game-flip";
import * as games from "../src/db/games.js";
import * as players from "../src/db/players.js";
import * as flip from "../src/db/flip-games.js";
import * as wires from "../src/db/wires.js";
import * as turns from "../src/db/turns.js";
import { registerConnection, removeConnection, hasPendingLeave, cancelPendingLeave } from "../src/ws/connection-manager.js";
import { handleMessage, handleDisconnect, DISCONNECT_GRACE_MS, FLIP_TURN_TIMEOUT_MS } from "../src/ws/message-handler.js";
import { broadcastGameState } from "../src/ws/state-broadcaster.js";
import { inRoomOrder } from "../src/ws/room-queue.js";
import { cancelFlipTurnTimeout, clearTurnDeadline, hasFlipTurnTimeout } from "../src/ws/flip-turn-timer.js";
import { makeGame, makePlayer, makeTurn, makeWire } from "./fixtures.js";

vi.mock("../src/db/client.js", () => ({ gameAction: (fn: unknown) => fn }));
vi.mock("../src/db/games.js");
vi.mock("../src/db/players.js");
vi.mock("../src/db/flip-games.js");
vi.mock("../src/db/wires.js");
vi.mock("../src/db/turns.js");

const room = makeGame({ id: "g", status: "active", gameType: "flip", currentTurnPlayerId: "a" });
const seats = ["a", "b", "c"].map((id, seatOrder) => makePlayer({ id, seatOrder, gameId: room.id }));
const sockets = seats.map(() => ({ readyState: 1, send: vi.fn() }) as unknown as WebSocket);
const send = (seat: number, type: string, data = {}) =>
  handleMessage(sockets[seat], JSON.stringify({ type, ...data }));

// One open hand can Hit again immediately. A duplicate must not become a
// second draw merely because the next decision belongs to the same player.
function oneActive() {
  const state = buildFlipGameState({
    players: seats,
    hands: { a: flipCards(["4"]), b: flipCards(["5"]), c: flipCards(["6"]) },
    statuses: { b: "frozen", c: "frozen" },
    turnPlayerId: "a",
    random: () => 0.25,
  });
  const shoe = [...state.shoe];
  const index = shoe.findIndex((card) => card.kind === "number" && card.value === 10);
  [shoe[0], shoe[index]] = [shoe[index], shoe[0]];
  return { ...state, shoe };
}

let state: FlipGameState;
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  state = oneActive();
  sockets.forEach((socket, i) => registerConnection(socket, seats[i].id, room.id));
  vi.mocked(games.getGameById).mockResolvedValue(room);
  vi.mocked(games.getGameCreatedVia).mockResolvedValue("lobby");
  vi.mocked(players.getPlayersByGameId).mockResolvedValue(seats);
  vi.mocked(flip.getFlipGameState).mockImplementation(async () => state);
  vi.mocked(flip.saveFlipGameState).mockImplementation(async (_, next) => { state = next as FlipGameState; });
  vi.mocked(flip.getFlipRoundScores).mockResolvedValue([]);
});

afterEach(() => {
  sockets.forEach(removeConnection);
  seats.forEach((p) => cancelPendingLeave(p.id));
  cancelFlipTurnTimeout(room.id);
  clearTurnDeadline(room.id);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// Block the first write, then let the other operation run until it is
// waiting for the first. Never require both to enter the critical section.
async function overlap(first: () => Promise<void>, second: () => Promise<void>) {
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  vi.mocked(flip.saveFlipGameState).mockImplementationOnce(async (_, next) => {
    started();
    await gate;
    state = next as FlipGameState;
  });
  const a = first();
  await entered;
  const b = second();
  await new Promise<void>((resolve) => setImmediate(resolve));
  resume();
  await Promise.all([a, b]);
}

describe("overlapping room operations", () => {
  it("keeps other rooms independent and releases the next command after a failure", async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const blocked = inRoomOrder("first", async () => {
      events.push("started");
      await gate;
      throw new Error("failed");
    });
    const next = inRoomOrder("first", async () => { events.push("next"); });
    await inRoomOrder("second", async () => { events.push("independent"); });
    expect(events).toEqual(["started", "independent"]);
    release();
    await expect(blocked).rejects.toThrow("failed");
    await next;
    expect(events).toEqual(["started", "independent", "next"]);
  });

  it("applies two players' freezes in arrival order and scores the round once", async () => {
    state = { ...state, players: state.players.map((p) => p.id === "b" ? { ...p, status: "active" } : p) };
    await overlap(() => send(0, "flip_freeze"), () => send(1, "flip_freeze"));
    expect(state.phase).toBe("awaiting-round-start");
    expect(state.players.map((p) => p.totalScore)).toEqual([4, 5, 6]);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
  });

  it("counts a double click on Hit only once even with one active seat", async () => {
    await overlap(() => send(0, "flip_hit"), () => send(0, "flip_hit"));
    expect(flip.saveFlipGameState).toHaveBeenCalledTimes(1);
    expect(state.players[0].hand).toHaveLength(2);
  });

  it("ignores a replay after reconnect but accepts a new decision from the same seat", async () => {
    const decision = () => JSON.parse(String(vi.mocked(sockets[0].send).mock.calls.at(-1)![0])).flip.decisionId;
    await broadcastGameState(room.id, room);
    const original = decision();
    expect(original).toBeTruthy();
    await send(0, "flip_hit", { decisionId: original });
    const next = decision();
    expect(next).not.toBe(original);
    removeConnection(sockets[0]);
    registerConnection(sockets[0], "a", room.id);
    await broadcastGameState(room.id, room);
    expect(decision()).toBe(next);
    await send(0, "flip_hit", { decisionId: original });
    expect(flip.saveFlipGameState).toHaveBeenCalledTimes(1);
    await send(0, "flip_freeze", { decisionId: next });
    expect(state.players.map((p) => p.totalScore)).toEqual([14, 5, 6]);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
  });

  it("never sends the old hand to a reconnecting player during a write", async () => {
    const reconnect = { readyState: 1, send: vi.fn() } as unknown as WebSocket;
    try {
      await overlap(() => send(0, "flip_hit"), async () => {
        removeConnection(sockets[1]);
        registerConnection(reconnect, "b", room.id);
        await broadcastGameState(room.id, room);
      });
      const views = vi.mocked(reconnect.send).mock.calls.map(([data]) => JSON.parse(String(data)).flip);
      expect(views.length).toBeGreaterThan(0);
      expect(views.every((view) => view.players[0].hand.length === 2)).toBe(true);
    } finally {
      removeConnection(reconnect);
    }
  });

  it("discards an automatic Freeze delayed behind a Hit for the same seat", async () => {
    await broadcastGameState(room.id, room);
    await vi.advanceTimersByTimeAsync(FLIP_TURN_TIMEOUT_MS - 1);
    await overlap(() => send(0, "flip_hit"), () => vi.advanceTimersByTimeAsync(1).then(() => {}));
    expect(flip.recordFlipRoundScores).not.toHaveBeenCalled();
    expect(state.phase).toBe("round-in-progress");
    expect(state.players[0].hand).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(FLIP_TURN_TIMEOUT_MS);
    expect(state.players.map((p) => p.totalScore)).toEqual([14, 5, 6]);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
  });

  it("checks the persisted decision even when a new turn has not been broadcast here", async () => {
    await broadcastGameState(room.id, room);
    const updated = { ...state, decisionId: "changed-on-another-connection" };
    state = updated;
    await vi.advanceTimersByTimeAsync(FLIP_TURN_TIMEOUT_MS);
    expect(flip.saveFlipGameState).not.toHaveBeenCalled();
    expect(flip.recordFlipRoundScores).not.toHaveBeenCalled();
    expect(hasFlipTurnTimeout(room.id)).toBe(true);
  });

  it("retries a rolled-back automatic score without another click or a new turn window", async () => {
    const initial = state;
    vi.mocked(flip.recordFlipRoundScores).mockImplementationOnce(async () => {
      state = initial; // model the transaction rollback
      throw new Error("score unavailable");
    });
    await broadcastGameState(room.id, room);
    await vi.advanceTimersByTimeAsync(FLIP_TURN_TIMEOUT_MS);
    expect(state.phase).toBe("round-in-progress");
    expect(hasFlipTurnTimeout(room.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.players.map((p) => p.totalScore)).toEqual([4, 5, 6]);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(2);
    expect(hasFlipTurnTimeout(room.id)).toBe(false);
  });

  it("publishes a committed automatic action after a failed read without freezing the next seat", async () => {
    state = { ...state, players: state.players.map((p) => p.id === "b" ? { ...p, status: "active" } : p) };
    await broadcastGameState(room.id, room);
    vi.mocked(flip.saveFlipGameState).mockImplementationOnce(async (_, next) => {
      state = next as FlipGameState;
      vi.mocked(flip.getFlipRoundScores).mockRejectedValueOnce(new Error("read failed"));
    });
    await vi.advanceTimersByTimeAsync(FLIP_TURN_TIMEOUT_MS + 1_000);
    expect(state.turnPlayerId).toBe("b");
    expect(flip.saveFlipGameState).toHaveBeenCalledTimes(1);
    expect(sockets[1].send).toHaveBeenCalledTimes(2);
    expect(hasFlipTurnTimeout(room.id)).toBe(true);
  });

  it.each([false, true])("rechecks the seat after a failed grace departure (reconnected=%s)", async (reconnected) => {
    vi.mocked(players.getPlayerById).mockResolvedValue(seats[1]);
    vi.mocked(players.getPlayersByGameId).mockResolvedValue([seats[0], seats[2]]);
    vi.mocked(players.deletePlayer).mockRejectedValueOnce(new Error("transient failure"));
    handleDisconnect(sockets[1]);
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS);
    expect(hasPendingLeave("b")).toBe(true);
    expect(games.deleteGame).not.toHaveBeenCalled();
    if (reconnected) registerConnection(sockets[1], "b", room.id);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(games.deleteGame).toHaveBeenCalledTimes(reconnected ? 0 : 1);
    expect(hasPendingLeave("b")).toBe(false);
  });

  it("ignores a late close after another socket took the seat", () => {
    const stale = { readyState: 2 } as WebSocket;
    removeConnection(sockets[1]);
    registerConnection(stale, "b", room.id);
    registerConnection(sockets[1], "b", room.id);
    handleDisconnect(stale);
    expect(hasPendingLeave("b")).toBe(false);
    expect(sockets[0].send).not.toHaveBeenCalled();
  });

  it("honors an explicit leave queued before the socket closes", async () => {
    vi.mocked(players.getPlayerById).mockResolvedValue(seats[1]);
    vi.mocked(players.getPlayersByGameId).mockResolvedValue([seats[0], seats[2]]);
    const leaving = send(1, "leave_game");
    handleDisconnect(sockets[1]);
    await leaving;
    expect(games.deleteGame).toHaveBeenCalledExactlyOnceWith(room.id);
    expect(hasPendingLeave("b")).toBe(false);
  });

  it("cannot change an accepted dual cut to a failure with a late second response", async () => {
    vi.mocked(games.getGameById).mockResolvedValue({
      ...room, gameType: "wire-game", pendingDualCutWireId: "w", pendingDualCutProposerId: "a",
    });
    vi.mocked(wires.getWireById).mockResolvedValue(makeWire({ id: "w", playerId: "b", status: "revealed" }));
    await send(1, "respond_dual_cut", { accepted: false });
    expect(sockets[1].send).toHaveBeenCalledWith(JSON.stringify({ type: "error", message: "Wire already cut or revealed" }));
    expect(turns.createTurn).not.toHaveBeenCalled();
    expect(games.clearPendingDualCut).not.toHaveBeenCalled();
  });

  it("logs one Wire turn for overlapping Double Detector requests", async () => {
    let game = { ...room, gameType: "wire-game" as const };
    let actor = seats[0];
    const rack = ["a", "a", "b"].map((playerId, i) => makeWire({ id: "w" + i, playerId, gameId: room.id }));
    vi.mocked(games.getGameById).mockImplementation(async () => game);
    vi.mocked(players.getPlayerById).mockImplementation(async () => actor);
    vi.mocked(players.markDoubleDetectorUsed).mockImplementation(async () => {
      actor = { ...actor, doubleDetectorUsed: true };
      return actor;
    });
    vi.mocked(wires.getWireById).mockImplementation(async (id) => rack.find((w) => w.id === id)!);
    vi.mocked(wires.getWiresByGameId).mockResolvedValue(rack);
    vi.mocked(turns.createTurn).mockResolvedValue(makeTurn({ actionType: "double_detector" }));
    vi.mocked(games.updateCurrentTurn).mockImplementation(async (_, currentTurnPlayerId) => {
      game = { ...game, currentTurnPlayerId };
      return game;
    });
    const detect = () => send(0, "double_detector", { targetWireId: "w0", targetWireId2: "w1" });
    await Promise.all([detect(), detect()]);
    expect(turns.createTurn).toHaveBeenCalledTimes(1);
    expect(game.currentTurnPlayerId).toBe("b");
  });
});
