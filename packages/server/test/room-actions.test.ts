import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { buildFlipGameState, flipCards, type FlipGameState } from "@tabletop/game-flip";
import * as games from "../src/db/games.js";
import * as players from "../src/db/players.js";
import * as flip from "../src/db/flip-games.js";
import * as wires from "../src/db/wires.js";
import * as turns from "../src/db/turns.js";
import {
  registerConnection, removeConnection, hasPendingLeave, cancelPendingLeave, getGameSockets,
  setAuthenticatedUser, getAuthenticatedUser, getConnectionInfo,
} from "../src/ws/connection-manager.js";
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
vi.mock("../src/db/tokens.js");
vi.mock("../src/db/candidates.js");

const room = makeGame({ id: "g", status: "active", gameType: "flip", currentTurnPlayerId: "a" });
const seats = ["a", "b", "c"].map((id, seatOrder) => makePlayer({ id, seatOrder, gameId: room.id }));
const sockets = seats.map(() => ({ readyState: 1, send: vi.fn(), terminate: vi.fn() }) as unknown as WebSocket);
function delivered(seat: number) {
  const mock = vi.mocked(sockets[seat].send).mock;
  return mock.calls.flatMap(([data], i) => mock.results[i].type === "throw" ? [] : [JSON.parse(String(data))]);
}
function failSend(seat: number) {
  vi.mocked(sockets[seat].send).mockImplementationOnce(() => { throw new Error("send failed"); });
}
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

  it.each(["explicit", "grace"])("recovers a committed %s Wire departure without deleting or announcing twice", async (cause) => {
    const active = { ...room, gameType: "wire-game" as const };
    const waiting = { ...active, status: "waiting" as const, currentTurnPlayerId: null };
    vi.mocked(games.getGameById).mockResolvedValueOnce(active)
      .mockRejectedValueOnce(new Error("post-commit read failed")).mockResolvedValue(waiting);
    vi.mocked(players.getPlayerById).mockResolvedValueOnce(seats[1]).mockResolvedValue(null);
    vi.mocked(players.getPlayersByGameId).mockResolvedValue([seats[0], seats[2]]);
    vi.mocked(wires.getWiresByGameId).mockResolvedValue([]);
    if (cause === "grace") {
      handleDisconnect(sockets[1]);
      await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS);
    } else {
      await send(1, "leave_game");
    }
    await vi.advanceTimersByTimeAsync(1_000);
    const messages = delivered(0);
    expect(messages.at(-1)).toMatchObject({ type: "game_state", game: waiting, wires: [] });
    expect(messages.filter((m) => m.type === "player_left")).toEqual([
      { type: "player_left", playerId: "b", playerName: seats[1].name, gameEnded: true },
    ]);
    expect(players.getPlayerById).toHaveBeenCalledTimes(1);
    expect(players.deletePlayer).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes the room and notifies both survivors despite a failed first send", async () => {
    vi.mocked(players.getPlayerById).mockResolvedValue(seats[1]);
    vi.mocked(players.getPlayersByGameId).mockResolvedValue([seats[0], seats[2]]);
    failSend(0);
    await send(1, "leave_game");
    expect(getGameSockets(room.id).size).toBe(0);
    expect(delivered(2)).toEqual([expect.objectContaining({ type: "room_closed" })]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered(0)).toEqual(delivered(2));
    expect(delivered(2)).toHaveLength(1);
    expect(games.deleteGame).toHaveBeenCalledTimes(1);
  });

  it.each(["automatic", "manual"])("delivers the final %s scores after a send failure without a live deadline", async (cause) => {
    await broadcastGameState(room.id, room);
    failSend(0);
    if (cause === "automatic") await vi.advanceTimersByTimeAsync(FLIP_TURN_TIMEOUT_MS);
    else await send(0, "flip_freeze");
    expect(delivered(2).at(-1).flip.phase).toBe("awaiting-round-start");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered(0).at(-1)).toMatchObject({
      type: "game_state", flip: { lastRoundResult: { scores: { a: 4, b: 5, c: 6 } } },
    });
    expect(delivered(2)).toHaveLength(2);
    expect(hasFlipTurnTimeout(room.id)).toBe(false);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
    expect(flip.saveFlipGameState).toHaveBeenCalledTimes(1);
  });

  it("recovers a manual round-end read without an automatic action or a client retry", async () => {
    vi.mocked(flip.getFlipRoundScores).mockRejectedValueOnce(new Error("read failed"));
    await send(0, "flip_freeze");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered(0)).toEqual([expect.objectContaining({ type: "game_state" })]);
    expect(delivered(1).at(-1).flip.lastRoundResult.scores).toEqual({ a: 4, b: 5, c: 6 });
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
    expect(flip.saveFlipGameState).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed send ahead of the next update on that socket only", async () => {
    failSend(0);
    await send(0, "flip_hit");
    await send(0, "flip_freeze");
    expect(delivered(2)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered(0).map((m) => m.flip.phase)).toEqual(["round-in-progress", "awaiting-round-start"]);
    expect(delivered(0).at(-1).flip.lastRoundResult.scores.a).toBe(14);
    expect(delivered(2)).toHaveLength(2);
  });

  it("cancels a failed refresh and the turn deadline on room closure", async () => {
    await broadcastGameState(room.id, room);
    vi.mocked(flip.getFlipRoundScores).mockRejectedValueOnce(new Error("read failed"));
    await send(0, "flip_hit");
    vi.mocked(players.getPlayerById).mockResolvedValue(seats[1]);
    vi.mocked(players.getPlayersByGameId).mockResolvedValue([seats[0], seats[2]]);
    await send(1, "leave_game");
    expect(delivered(2).at(-1).type).toBe("room_closed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a live view only on the failed socket and keeps the new decision deadline", async () => {
    state = { ...state, players: state.players.map((p) => p.id === "b" ? { ...p, status: "active" } : p) };
    await broadcastGameState(room.id, room);
    failSend(0);
    await vi.advanceTimersByTimeAsync(FLIP_TURN_TIMEOUT_MS);
    const view = delivered(1).at(-1).flip;
    expect(view.turnPlayerId).toBe("b");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered(0).at(-1).flip).toEqual(view);
    expect(delivered(1)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(FLIP_TURN_TIMEOUT_MS - 1_000);
    expect(flip.saveFlipGameState).toHaveBeenCalledTimes(2);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
  });

  it("drops a queued frame when the socket is reassigned", async () => {
    failSend(0);
    await send(0, "flip_hit");
    removeConnection(sockets[0]);
    registerConnection(sockets[0], "other-seat", "other-room");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered(0)).toEqual([]);
  });

  it.each(["backoff", "overflow"])("bounds recovery for a persistently failing socket (%s)", async (mode) => {
    vi.mocked(sockets[0].send).mockImplementation(() => { throw new Error("broken"); });
    await broadcastGameState(room.id, room);
    if (mode === "overflow") {
      for (let i = 0; i < 32; i++) await broadcastGameState(room.id, room);
    }
    await vi.advanceTimersByTimeAsync(7_000);
    expect(sockets[0].terminate).toHaveBeenCalledTimes(1);
    expect(sockets[0].send).toHaveBeenCalledTimes(mode === "overflow" ? 1 : 4);
    expect(delivered(2)).toHaveLength(mode === "overflow" ? 33 : 1);
  });

  it("forces reconnect on an ambiguous asynchronous write error without replaying the move", async () => {
    await send(0, "flip_freeze");
    const complete = vi.mocked(sockets[0].send).mock.calls[0][1];
    expect(complete).toBeTypeOf("function");
    if (typeof complete === "function") complete(new Error("write failed"));
    expect(sockets[0].terminate).toHaveBeenCalledTimes(1);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
    expect(delivered(1)).toHaveLength(1);
  });

  it.each(["flip_hit", "leave_game"])("revokes a closing socket before its queued %s", async (type) => {
    vi.mocked(players.getPlayerById).mockResolvedValue(seats[0]);
    const old = { readyState: 1, send: vi.fn(), close: vi.fn() };
    const socket = old as unknown as WebSocket;
    removeConnection(sockets[0]);
    registerConnection(socket, "a", room.id);
    setAuthenticatedUser(socket, { profileId: "p", name: "A" });
    const replacement = inRoomOrder(room.id, async () => registerConnection(sockets[0], "a", room.id));
    const queued = handleMessage(socket, JSON.stringify({ type }));
    old.readyState = 2; // close event hasn't fired when registration runs
    await Promise.all([replacement, queued]);
    expect(flip.saveFlipGameState).not.toHaveBeenCalled();
    expect(players.deletePlayer).not.toHaveBeenCalled();
    expect(getAuthenticatedUser(socket)).toBeUndefined();
    expect(getConnectionInfo(socket)).toBeUndefined();
    expect(old.close).not.toHaveBeenCalled();
    handleDisconnect(socket);
    expect(getGameSockets(room.id).get("a")).toBe(sockets[0]);
    expect(hasPendingLeave("a")).toBe(false);
  });

  it("does not apply the old socket's queued leave to its replacement's grace period", async () => {
    const replacement = { readyState: 1, send: vi.fn() } as unknown as WebSocket;
    vi.mocked(players.getPlayerById).mockResolvedValue(seats[1]);
    const stale = { readyState: 2, send: vi.fn() } as unknown as WebSocket;
    removeConnection(sockets[1]);
    registerConnection(stale, "b", room.id);
    const swap = inRoomOrder(room.id, async () => {
      registerConnection(replacement, "b", room.id);
      handleDisconnect(replacement);
    });
    const queued = handleMessage(stale, JSON.stringify({ type: "leave_game" }));
    await Promise.all([swap, queued]);
    expect(hasPendingLeave("b")).toBe(true);
    expect(players.deletePlayer).not.toHaveBeenCalled();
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
    expect(sockets[1].send).toHaveBeenCalledWith(JSON.stringify({ type: "error", message: "Wire already cut or revealed" }), expect.any(Function));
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
    failSend(0);
    await Promise.all([detect(), detect()]);
    expect(delivered(1)[0].turn.result).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered(0)[0].turn.result).toBe("success");
    expect(delivered(1)).toHaveLength(1);
    expect(turns.createTurn).toHaveBeenCalledTimes(1);
    expect(game.currentTurnPlayerId).toBe("b");
  });
});
