import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { WebSocket } from "ws";
import { buildFlipGameState, flipCards } from "@tabletop/game-flip";
import { buildApp } from "../src/app.js";
import * as games from "../src/db/games.js";
import * as players from "../src/db/players.js";
import * as flip from "../src/db/flip-games.js";
import * as profiles from "../src/db/profiles.js";
import {
  cancelPendingLeave, getPlayerSocket, hasPendingLeave, removeConnection,
} from "../src/ws/connection-manager.js";
import { flipDecisionId } from "../src/ws/flip-actions.js";
import { cancelFlipTurnTimeout, clearTurnDeadline } from "../src/ws/flip-turn-timer.js";
import { DISCONNECT_GRACE_MS } from "../src/ws/message-handler.js";
import { inRoomOrder } from "../src/ws/room-queue.js";
import { makeGame, makePlayer, makeProfile } from "./fixtures.js";
import { authenticateMessage, invite, stubSessionSecret, ticketFor } from "./session-helpers.js";

vi.mock("../src/db/client.js", () => ({ gameAction: (fn: unknown) => fn }));
vi.mock("../src/db/games.js");
vi.mock("../src/db/players.js");
vi.mock("../src/db/profiles.js");
vi.mock("../src/db/flip-games.js");

const host = makePlayer({ id: "host", gameId: "room", name: "Alice" });
const room = makeGame({ id: host.gameId, captainId: host.id, gameType: "flip" });
const profile = makeProfile({ id: "profile", name: host.name });
const current = () => getPlayerSocket(room.id, host.id);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
let app: Awaited<ReturnType<typeof buildApp>>;
let endpoint: string;
const clients: WebSocket[] = [];

// Use the actual HTTP upgrade. Only the game clocks are simulated. Wait for
// socket events rather than guessing when a loopback frame has been handled.
async function reconnect() {
  const messages: string[] = [];
  const accepted = once(app.websocketServer, "connection");
  const client = new WebSocket(endpoint);
  clients.push(client);
  client.on("message", (raw) => messages.push(JSON.parse(raw.toString()).type));
  const [[peer]] = await Promise.all([accepted, once(client, "open")]);
  const received = async (type: string) => {
    while (!messages.includes(type)) await once(client, "message");
  };
  const send = async (message: object) => {
    const frame = once(peer, "message");
    client.send(JSON.stringify(message));
    await frame;
  };
  await send(JSON.parse(authenticateMessage(ticketFor(profile.id, profile.name), profile.id)));
  const drop = async () => {
    const closed = once(peer, "close");
    client.terminate();
    await closed;
  };
  return { client, messages, peer: peer as WebSocket, send, received, drop };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("LOG_LEVEL", "silent");
  stubSessionSecret();
  invite(profile.name);
  app = await buildApp();
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  endpoint = url.replace(/^http:/, "ws:") + "/ws";
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.mocked(profiles.getProfileById).mockResolvedValue(profile);
  vi.mocked(players.getActivePlayerByProfileId).mockResolvedValue(host);
  vi.mocked(players.getPlayerById).mockResolvedValue(host);
  vi.mocked(players.getPlayersByGameId).mockResolvedValue([host]);
  vi.mocked(games.getGameById).mockResolvedValue(room);
  vi.mocked(flip.getFlipGameState).mockResolvedValue(null);
  const old = await reconnect();
  await old.received("game_state");
  expect(current()).toBe(old.peer);
  await old.drop();
  expect(hasPendingLeave(host.id)).toBe(true);
  vi.clearAllMocks();
});

afterEach(async () => {
  const socket = current();
  if (socket) removeConnection(socket);
  const closed = [...app.websocketServer.clients].map((peer) => once(peer, "close"));
  for (const client of clients.splice(0)) client.terminate();
  await Promise.all(closed);
  cancelFlipTurnTimeout(room.id);
  clearTurnDeadline(room.id);
  cancelPendingLeave(host.id);
  vi.useRealTimers();
  await app.close();
  vi.unstubAllEnvs();
});

describe("reclaiming a seat through the WebSocket route", () => {
  it.each([
    ["active player", players.getActivePlayerByProfileId],
    ["game", games.getGameById],
    ["seat", players.getPlayerById],
  ] as const)("rechecks a failed %s read before the host's grace leave can commit", async (_, read) => {
    // Start the lookup just before expiry. The timer may fire during backoff.
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS - 10);
    vi.mocked(read).mockRejectedValueOnce(new Error("transient"));
    const { messages, send, received } = await reconnect();
    await send({ type: "player_ready" });
    expect(players.markPlayerReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await inRoomOrder(room.id, async () => {});
    await received("game_state");
    expect(games.deleteGame).not.toHaveBeenCalled();
    expect(current()?.readyState).toBe(1);
    expect(hasPendingLeave(host.id)).toBe(false);
    expect(messages).toContain("player_reconnected");
    expect(messages).toContain("game_state");
    expect(players.markPlayerReady).toHaveBeenCalledExactlyOnceWith(host.id);
  });

  it("does not let an older retry take the seat or play after a replacement connects", async () => {
    vi.mocked(games.getGameById).mockRejectedValueOnce(new Error("transient"));
    const first = await reconnect();
    await first.send({ type: "player_ready" });
    const second = await reconnect();
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS + 1);
    await second.received("game_state");
    if (first.client.readyState !== WebSocket.CLOSED) await once(first.client, "close");
    expect(first.messages).not.toContain("game_state");
    expect(second.messages).toContain("game_state");
    expect(players.markPlayerReady).not.toHaveBeenCalled();
    expect(games.deleteGame).not.toHaveBeenCalled();
    expect(first.client.readyState).not.toBe(1);
    await second.send({ type: "player_ready" });
    await inRoomOrder(room.id, async () => {});
    expect(players.markPlayerReady).toHaveBeenCalledExactlyOnceWith(host.id);
  });

  it("refuses an old socket's queued Freeze but lets the replacement make that move", async () => {
    const seats = [host, makePlayer({ id: "b", gameId: room.id }), makePlayer({ id: "c", gameId: room.id })];
    const active = { ...room, status: "active" as const };
    let state = buildFlipGameState({
      players: seats, turnPlayerId: host.id, random: () => 0.25,
      hands: { host: flipCards(["4"]), b: flipCards(["5"]), c: flipCards(["6"]) },
      statuses: { b: "frozen", c: "frozen" },
    });
    vi.mocked(games.getGameById).mockResolvedValue(active);
    vi.mocked(games.getGameCreatedVia).mockResolvedValue("lobby");
    vi.mocked(players.getPlayersByGameId).mockResolvedValue(seats);
    vi.mocked(flip.getFlipGameState).mockImplementation(async () => state);
    vi.mocked(flip.getFlipRoundScores).mockResolvedValue([]);
    vi.mocked(flip.saveFlipGameState).mockImplementation(async (_, next) => { state = next as typeof state; });

    const old = await reconnect();
    await old.received("game_state");
    // Pause the replacement inside room order. The old client is still
    // connected when its valid move reaches the server behind that lookup.
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(games.getGameById).mockImplementationOnce(async () => {
      entered();
      await hold;
      return active;
    });
    const next = await reconnect();
    await reading;
    const move = { type: "flip_freeze", decisionId: flipDecisionId(state) };
    try {
      expect(current()).toBe(old.peer);
      await old.send(move);
    } finally {
      release();
    }
    await next.received("game_state");
    await inRoomOrder(room.id, async () => {});
    expect(current()).toBe(next.peer);
    expect(flip.saveFlipGameState).not.toHaveBeenCalled();
    expect(flip.recordFlipRoundScores).not.toHaveBeenCalled();

    await next.send(move);
    await inRoomOrder(room.id, async () => {});
    expect(flip.saveFlipGameState).toHaveBeenCalledTimes(1);
    expect(flip.recordFlipRoundScores).toHaveBeenCalledTimes(1);
    expect(state.lastRoundResult?.scores).toEqual({ host: 4, b: 5, c: 6 });
  });

  it("does not cancel grace or register a seat that disappeared during a retry", async () => {
    vi.mocked(players.getPlayerById).mockRejectedValueOnce(new Error("transient")).mockResolvedValue(null);
    const { messages } = await reconnect();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(players.getPlayerById).toHaveBeenCalledTimes(2);
    expect(current()).toBeUndefined();
    expect(hasPendingLeave(host.id)).toBe(true);
    expect(messages).not.toContain("game_state");
  });

  it("preserves the original leave deadline when the returning socket closes during a retry", async () => {
    vi.mocked(games.getGameById).mockRejectedValueOnce(new Error("transient"));
    const { drop } = await reconnect();
    await drop();
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS - 1);
    expect(current()).toBeUndefined();
    expect(hasPendingLeave(host.id)).toBe(true);
    expect(games.deleteGame).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(games.deleteGame).toHaveBeenCalledExactlyOnceWith(room.id);
  });

  it("releases an expired grace leave if a stalled return is abandoned", async () => {
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS - 10);
    let resolve!: (value: typeof host) => void;
    vi.mocked(players.getActivePlayerByProfileId).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const { drop } = await reconnect();
    await vi.advanceTimersByTimeAsync(15);
    expect(games.deleteGame).not.toHaveBeenCalled();
    await drop();
    await inRoomOrder(room.id, async () => {});
    expect(games.deleteGame).toHaveBeenCalledExactlyOnceWith(room.id);
    resolve(host);
    await tick();
    expect(current()).toBeUndefined();
    expect(hasPendingLeave(host.id)).toBe(false);
  });

  it("closes for client retry if reads keep failing and leaves the real grace timer intact", async () => {
    vi.mocked(players.getPlayerById).mockRejectedValue(new Error("persistent"));
    const { client } = await reconnect();
    await vi.advanceTimersByTimeAsync(5_000);
    if (client.readyState !== WebSocket.CLOSED) await once(client, "close");
    expect(client.readyState).not.toBe(1);
    expect(current()).toBeUndefined();
    expect(hasPendingLeave(host.id)).toBe(true);
    expect(vi.mocked(players.getPlayerById).mock.calls.length).toBeLessThan(8);
    vi.mocked(players.getPlayerById).mockResolvedValue(host);
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS);
    expect(games.deleteGame).toHaveBeenCalledExactlyOnceWith(room.id);
  });
});
