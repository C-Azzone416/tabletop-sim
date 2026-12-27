import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import * as games from "../src/db/games.js";
import * as players from "../src/db/players.js";
import * as flip from "../src/db/flip-games.js";
import * as profiles from "../src/db/profiles.js";
import {
  cancelPendingLeave, getPlayerSocket, hasPendingLeave, registerConnection,
  removeConnection, setAuthenticatedUser,
} from "../src/ws/connection-manager.js";
import { DISCONNECT_GRACE_MS, handleDisconnect } from "../src/ws/message-handler.js";
import { inRoomOrder } from "../src/ws/room-queue.js";
import { makeGame, makePlayer, makeProfile } from "./fixtures.js";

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
const clients: WebSocket[] = [];

async function reconnect() {
  const messages: string[] = [];
  const client = await app.injectWS("/ws?profileId=profile&name=Alice", {}, {
    onInit: (ws) => ws.on("message", (raw) => messages.push(JSON.parse(raw.toString()).type)),
  });
  clients.push(client);
  await tick();
  return { client, messages };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("LOG_LEVEL", "silent");
  app = await buildApp();
  await app.ready();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.mocked(profiles.getProfileById).mockResolvedValue(profile);
  vi.mocked(players.getActivePlayerByProfileId).mockResolvedValue(host);
  vi.mocked(players.getPlayerById).mockResolvedValue(host);
  vi.mocked(players.getPlayersByGameId).mockResolvedValue([host]);
  vi.mocked(games.getGameById).mockResolvedValue(room);
  vi.mocked(flip.getFlipGameState).mockResolvedValue(null);
  const old = { readyState: 3 } as WebSocket;
  setAuthenticatedUser(old, { profileId: profile.id, name: host.name });
  registerConnection(old, host.id, room.id);
  handleDisconnect(old);
  expect(hasPendingLeave(host.id)).toBe(true);
});

afterEach(async () => {
  const socket = current();
  if (socket) removeConnection(socket);
  for (const client of clients.splice(0)) client.terminate();
  await tick();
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
    const { client, messages } = await reconnect();
    client.send(JSON.stringify({ type: "player_ready" }));
    await tick();
    expect(players.markPlayerReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await inRoomOrder(room.id, async () => {});
    await tick();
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
    first.client.send(JSON.stringify({ type: "player_ready" }));
    await tick();
    const second = await reconnect();
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS + 1);
    await tick();
    expect(first.messages).not.toContain("game_state");
    expect(second.messages).toContain("game_state");
    expect(players.markPlayerReady).not.toHaveBeenCalled();
    expect(games.deleteGame).not.toHaveBeenCalled();
    expect(first.client.readyState).not.toBe(1);
    second.client.send(JSON.stringify({ type: "player_ready" }));
    await tick();
    expect(players.markPlayerReady).toHaveBeenCalledExactlyOnceWith(host.id);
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
    const { client } = await reconnect();
    client.terminate();
    await tick();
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
    const { client } = await reconnect();
    await vi.advanceTimersByTimeAsync(15);
    expect(games.deleteGame).not.toHaveBeenCalled();
    client.terminate();
    await tick();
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
    await tick();
    expect(client.readyState).not.toBe(1);
    expect(current()).toBeUndefined();
    expect(hasPendingLeave(host.id)).toBe(true);
    expect(vi.mocked(players.getPlayerById).mock.calls.length).toBeLessThan(8);
    vi.mocked(players.getPlayerById).mockResolvedValue(host);
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS);
    expect(games.deleteGame).toHaveBeenCalledExactlyOnceWith(room.id);
  });
});
