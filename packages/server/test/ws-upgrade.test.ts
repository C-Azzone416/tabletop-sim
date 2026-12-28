import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { WebSocket } from "ws";
import { buildApp } from "../src/app.js";
import * as games from "../src/db/games.js";
import * as players from "../src/db/players.js";
import * as flip from "../src/db/flip-games.js";
import * as profiles from "../src/db/profiles.js";
import {
  cancelPendingLeave, getPlayerSocket, hasPendingLeave, removeConnection, schedulePendingLeave,
} from "../src/ws/connection-manager.js";
import { makeGame, makePlayer, makeProfile } from "./fixtures.js";
import {
  authenticateMessage, invite, sessionTokenFor, stubSessionSecret, ticketFor,
} from "./session-helpers.js";

// Admission to the game socket, over real local connections with a mocked DB.

vi.mock("../src/db/client.js", () => ({ gameAction: (fn: unknown) => fn }));
vi.mock("../src/db/games.js");
vi.mock("../src/db/players.js");
vi.mock("../src/db/profiles.js");
vi.mock("../src/db/flip-games.js");

const seat = makePlayer({ id: "seat", gameId: "room", name: "Alice" });
const room = makeGame({ id: seat.gameId, captainId: seat.id, gameType: "flip", joinCode: "ROOM01" });
const profile = makeProfile({ id: "profile", name: "Alice" });
const ready = JSON.stringify({ type: "player_ready" });
let app: Awaited<ReturnType<typeof buildApp>>;
let endpoint: string;
const clients: WebSocket[] = [];

async function open(query = "") {
  const messages: string[] = [];
  const accepted = once(app.websocketServer, "connection");
  const client = new WebSocket(endpoint + query);
  clients.push(client);
  client.on("message", (raw) => messages.push(JSON.parse(raw.toString()).type));
  const closed = new Promise<number>((resolve) => client.once("close", resolve));
  const [[peer]] = await Promise.all([accepted, once(client, "open")]);
  const received = async (type: string) => {
    while (!messages.includes(type)) await once(client, "message");
  };
  const send = async (data: string) => {
    const frame = once(peer, "message");
    client.send(data);
    await frame;
  };
  return { client, peer: peer as WebSocket, messages, closed, received, send };
}

const signIn = (joinCode: string | undefined = room.joinCode, expected = profile.id) =>
  authenticateMessage(ticketFor(profile.id, profile.name), expected, joinCode);

const expectNoSideEffects = () => {
  expect(getPlayerSocket(room.id, seat.id)).toBeUndefined();
  expect(players.markPlayerReady).not.toHaveBeenCalled();
};

async function start() {
  app = await buildApp();
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  endpoint = url.replace(/^http:/, "ws:") + "/ws";
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("LOG_LEVEL", "silent");
  vi.stubEnv("ENABLE_DEV_SEED", "");
  stubSessionSecret();
  invite(profile.name);
  vi.mocked(profiles.getProfileById).mockResolvedValue(profile);
  vi.mocked(players.getSeatByProfileAndJoinCode).mockResolvedValue(seat);
  vi.mocked(players.getActivePlayerByProfileId).mockResolvedValue(seat);
  vi.mocked(players.getPlayerById).mockResolvedValue(seat);
  vi.mocked(players.getPlayersByGameId).mockResolvedValue([seat]);
  vi.mocked(players.markPlayerReady).mockResolvedValue(seat);
  vi.mocked(games.getGameById).mockResolvedValue(room);
  vi.mocked(flip.getFlipGameState).mockResolvedValue(null);
  await start();
});

afterEach(async () => {
  const socket = getPlayerSocket(room.id, seat.id);
  if (socket) removeConnection(socket);
  const closed = [...app.websocketServer.clients].map((peer) => once(peer, "close"));
  for (const client of clients.splice(0)) client.terminate();
  await Promise.all(closed);
  cancelPendingLeave(seat.id);
  vi.useRealTimers();
  await app.close();
  vi.unstubAllEnvs();
});

describe("game socket — signed-in players", () => {
  it("admits a ticket holder to the seat in the page's room", async () => {
    const socket = await open();
    await socket.send(signIn());
    await socket.received("game_state");

    expect(getPlayerSocket(room.id, seat.id)).toBe(socket.peer);
    expect(players.getSeatByProfileAndJoinCode).toHaveBeenCalledWith(profile.id, room.joinCode);
    expect(players.getActivePlayerByProfileId).not.toHaveBeenCalled();
  });

  it("without a room, resumes the player's current seat", async () => {
    const socket = await open();
    await socket.send(authenticateMessage(ticketFor(profile.id, profile.name), profile.id));
    await socket.received("game_state");

    expect(players.getActivePlayerByProfileId).toHaveBeenCalledWith(profile.id);
  });

  it.each([
    ["a command before authenticating", () => ready],
    ["a name and profile id alone", () => JSON.stringify({ type: "authenticate", profileId: profile.id, name: profile.name })],
    ["a session where a ticket belongs", () => authenticateMessage(sessionTokenFor(profile.id, profile.name), profile.id)],
    ["an altered ticket", () => authenticateMessage(`${ticketFor(profile.id, profile.name)}x`, profile.id)],
    ["a replaced invitation", () => {
      const message = signIn();
      invite(profile.name);
      return message;
    }],
    ["a removed invitation", () => {
      const message = signIn();
      invite("Somebody");
      return message;
    }],
    ["another server's key", () => {
      const message = signIn();
      stubSessionSecret();
      return message;
    }],
    ["unreadable input", () => "not json"],
  ])("refuses %s before reading or changing anything", async (_, first) => {
    const socket = await open(`?profileId=${profile.id}&name=${profile.name}&joinCode=${room.joinCode}`);
    socket.client.send(first());
    socket.client.send(ready);

    expect(await socket.closed).toBe(4001);
    expect(profiles.getProfileById).not.toHaveBeenCalled();
    expect(players.getSeatByProfileAndJoinCode).not.toHaveBeenCalled();
    expectNoSideEffects();
  });

  it("refuses a ticket for a different account than the page was loaded for", async () => {
    const socket = await open();
    socket.client.send(signIn(room.joinCode, "another-profile"));
    socket.client.send(ready);

    expect(await socket.closed).toBe(4004);
    expect(players.getSeatByProfileAndJoinCode).not.toHaveBeenCalled();
    expectNoSideEffects();
  });

  it("leaves a pending leave alone when the player has no seat in the page's room", async () => {
    const expire = vi.fn();
    schedulePendingLeave(seat.id, 60_000, expire);
    vi.mocked(players.getSeatByProfileAndJoinCode).mockResolvedValue(null);

    const socket = await open();
    socket.client.send(signIn("OTHER1"));
    socket.client.send(ready);

    expect(await socket.closed).toBe(4004);
    expect(hasPendingLeave(seat.id)).toBe(true);
    expectNoSideEffects();
  });

  it("outlasts its ticket and ends with the session", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const expiresAt = Math.floor(Date.now() / 1000) * 1000 + 60 * 60 * 1000;
    const socket = await open();
    await socket.send(authenticateMessage(
      ticketFor(profile.id, profile.name, undefined, expiresAt), profile.id, room.joinCode,
    ));
    await socket.received("game_state");

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    await socket.send(ready);
    await vi.waitFor(() => expect(players.markPlayerReady).toHaveBeenCalledOnce());
    expect(socket.client.readyState).toBe(WebSocket.OPEN);

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(await socket.closed).toBe(4001);
  });

  it.each([
    ["removed", () => invite("Somebody")],
    ["replaced", () => invite(profile.name)],
  ])("runs nothing more once the invitation is %s", async (_, change) => {
    const socket = await open();
    await socket.send(signIn());
    await socket.received("game_state");

    change();
    socket.client.send(ready);

    expect(await socket.closed).toBe(4001);
    expect(players.markPlayerReady).not.toHaveBeenCalled();
  });
});

describe("game socket — dev fixture seats", () => {
  const query = `?profileId=profile&name=Alice&joinCode=ROOM01`;

  async function devServer(nodeEnv = "test", enabled = "true") {
    await app.close();
    vi.stubEnv("ENABLE_DEV_SEED", enabled);
    vi.stubEnv("NODE_ENV", nodeEnv);
    await start();
  }

  it.each([
    ["dev seeding is off", "test", ""],
    ["running in production", "production", "true"],
  ])("do not exist when %s", async (_, nodeEnv, enabled) => {
    vi.stubEnv("API_ACCESS_KEY", "");
    vi.stubEnv("PROFILE_ALLOWLIST", "Alice");
    if (nodeEnv === "production") vi.stubEnv("API_ACCESS_KEY", "made-up-key");
    await devServer(nodeEnv, enabled);
    vi.mocked(games.getGameCreatedVia).mockResolvedValue("dev_seed");

    const socket = await open(nodeEnv === "production" ? `${query}&apiKey=made-up-key` : query);
    socket.client.send(ready);

    expect(await socket.closed).toBe(4001);
    expectNoSideEffects();
  });

  it("take a seat in a dev-seeded room", async () => {
    await devServer();
    vi.mocked(games.getGameCreatedVia).mockResolvedValue("dev_seed");

    const socket = await open(query);
    await socket.received("game_state");

    expect(getPlayerSocket(room.id, seat.id)).toBe(socket.peer);
    expect(players.getActivePlayerByProfileId).not.toHaveBeenCalled();
  });

  it("never take a seat in an ordinary room, whatever the name and id", async () => {
    await devServer();
    vi.mocked(games.getGameCreatedVia).mockResolvedValue("lobby");
    schedulePendingLeave(seat.id, 60_000, vi.fn());

    const socket = await open(query);
    socket.client.send(ready);

    expect(await socket.closed).toBe(4004);
    expect(hasPendingLeave(seat.id)).toBe(true);
    expectNoSideEffects();
  });

  it("cannot create or join a room", async () => {
    await devServer();
    vi.mocked(games.getGameCreatedVia).mockResolvedValue("dev_seed");
    const socket = await open(query);
    await socket.received("game_state");

    socket.client.send(JSON.stringify({ type: "join_game", joinCode: "ABC123", playerName: "Alice" }));
    await socket.received("error");

    expect(games.getGameByJoinCode).not.toHaveBeenCalled();
  });

  it("do not supersede a signed-in player's reconnect", async () => {
    await devServer();
    vi.mocked(games.getGameCreatedVia).mockResolvedValue("dev_seed");
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(players.getActivePlayerByProfileId).mockImplementationOnce(async () => {
      await hold;
      return seat;
    });
    const player = await open();
    await player.send(authenticateMessage(ticketFor(profile.id, profile.name), profile.id));
    await vi.waitFor(() => expect(players.getActivePlayerByProfileId).toHaveBeenCalled());

    const fixture = await open(query);
    await fixture.received("game_state");
    release();

    await player.received("game_state");
    expect(player.client.readyState).toBe(WebSocket.OPEN);
    expect(getPlayerSocket(room.id, seat.id)).toBe(player.peer);
  });
});
