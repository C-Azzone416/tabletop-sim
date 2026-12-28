import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { makeProfile, makeGame, makePlayer, makeWire, resetIds } from "./fixtures.js";
import { FLIP_SCENARIOS } from "../src/dev/flip-scenarios.js";

vi.mock("../src/db/profiles.js", () => ({
  getProfileByName: vi.fn(),
  getProfileById: vi.fn(),
  createProfile: vi.fn(),
}));

vi.mock("../src/db/games.js", () => ({
  createGame: vi.fn(),
  getGameById: vi.fn(),
  getGameByJoinCode: vi.fn(),
  updateGameStatus: vi.fn(),
  updateGameCaptain: vi.fn(),
  updateCurrentTurn: vi.fn(),
  updateDetonator: vi.fn(),
  updateMission: vi.fn(),
  deleteGame: vi.fn(),
}));

vi.mock("../src/db/players.js", () => ({
  createPlayer: vi.fn(),
  getPlayersByGameId: vi.fn(),
  getPlayerProfileIdsByGameId: vi.fn(),
  getPlayerById: vi.fn(),
  getActivePlayerByProfileId: vi.fn(),
  markDoubleDetectorUsed: vi.fn(),
}));

vi.mock("../src/db/flip-games.js", () => ({
  saveFlipGameState: vi.fn(),
  getFlipGameState: vi.fn(),
  recordFlipRoundScores: vi.fn(),
  getFlipRoundScores: vi.fn(),
}));

vi.mock("../src/db/tokens.js", () => ({
  createInfoToken: vi.fn(),
  deleteDevInfoTokensByGameId: vi.fn(),
  getInfoTokensByGameId: vi.fn(),
  createValidationToken: vi.fn(),
  getValidationTokensByGameId: vi.fn(),
}));

vi.mock("../src/db/wires.js", () => ({
  getWiresByPlayerId: vi.fn(),
  getWiresByGameId: vi.fn(),
  createWire: vi.fn(),
  getWireById: vi.fn(),
  updateWireStatus: vi.fn(),
  updateWirePlayer: vi.fn(),
  getWiresByValueAndGame: vi.fn(),
  getWiresByValueColorAndGame: vi.fn(),
  revealRedWires: vi.fn(),
}));

vi.mock("../src/ws/connection-manager.js", () => ({
  registerConnection: vi.fn(),
  getConnectionInfo: vi.fn(),
  getGameSockets: vi.fn(),
  broadcastToGame: vi.fn(),
  getAuthenticatedUser: vi.fn(),
  setAuthenticatedUser: vi.fn(),
  removeConnection: vi.fn(),
}));

vi.mock("../src/ws/auth.js", () => ({
  authenticateProfile: vi.fn().mockResolvedValue(null),
}));

// The verifier has its own tests; here every invitation is good unless a test
// says otherwise.
vi.mock("../src/auth/invitations.js", () => ({
  verifyInvitation: vi.fn(),
  currentRevision: vi.fn(),
  InvitationConfigError: class InvitationConfigError extends Error {},
}));

vi.mock("../src/ws/message-handler.js", () => ({
  handleMessage: vi.fn(),
}));

vi.mock("../src/ws/state-broadcaster.js", () => ({
  broadcastGameState: vi.fn(),
  buildPlayerView: vi.fn((wires) => wires),
}));

vi.mock("../src/db/migrations.js", () => ({
  getMigrationsStatus: vi.fn(),
}));

vi.mock("../src/db/outcomes.js", () => ({
  upsertMissionOutcome: vi.fn(),
  getMissionOutcomesByProfileId: vi.fn(),
}));

vi.mock("../src/engine/game-engine.js", () => ({
  createGame: vi.fn(),
  startGame: vi.fn(),
  joinGame: vi.fn(),
  executePlayerReady: vi.fn(),
  completeSetup: vi.fn(),
  executeProposeDualCut: vi.fn(),
  executeRespondDualCut: vi.fn(),
  executeCompleteDualCut: vi.fn(),
  executeSoloCut: vi.fn(),
  executeDoubleDetector: vi.fn(),
  executeRevealReds: vi.fn(),
  advanceTurn: vi.fn(),
}));

import * as profilesDb from "../src/db/profiles.js";
import * as playersDb from "../src/db/players.js";
import * as wiresDb from "../src/db/wires.js";
import * as gamesDb from "../src/db/games.js";
import * as tokensDb from "../src/db/tokens.js";
import * as engine from "../src/engine/game-engine.js";
import * as stateBroadcaster from "../src/ws/state-broadcaster.js";
import * as migrationsDb from "../src/db/migrations.js";
import * as outcomesDb from "../src/db/outcomes.js";
import * as wsAuth from "../src/ws/auth.js";
import * as flipGamesDb from "../src/db/flip-games.js";
import * as invitations from "../src/auth/invitations.js";
import { buildApp } from "../src/app.js";
import { sessionTokenFor, stubSessionSecret, ticketFor } from "./session-helpers.js";

const mockProfilesDb = vi.mocked(profilesDb);
const mockPlayersDb = vi.mocked(playersDb);
const mockWiresDb = vi.mocked(wiresDb);
const mockGamesDb = vi.mocked(gamesDb);
const mockTokensDb = vi.mocked(tokensDb);
const mockEngine = vi.mocked(engine);
const mockStateBroadcaster = vi.mocked(stateBroadcaster);
const mockMigrationsDb = vi.mocked(migrationsDb);
const mockWsAuth = vi.mocked(wsAuth);
const mockFlipGamesDb = vi.mocked(flipGamesDb);
const mockInvitations = vi.mocked(invitations);

const signedIn = () => ({ authorization: `Bearer ${ticketFor("prof-1", "Alice", "rev")}` });

describe("routes", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    resetIds();
    vi.clearAllMocks();
    stubSessionSecret();
    mockInvitations.verifyInvitation.mockImplementation(async (name) => ({ name, revision: "rev" }));
    mockInvitations.currentRevision.mockReturnValue("rev");
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  describe("GET /health", () => {
    it("returns 200 with status ok", async () => {
      const res = await app.inject({ method: "GET", url: "/health" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: "ok" });
    });
  });

  describe("GET /healthz", () => {
    it("returns 200 with status ok", async () => {
      const res = await app.inject({ method: "GET", url: "/healthz" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: "ok" });
    });
  });

  // #481 — lets a post-deploy check ask which commit is actually running.
  describe("GET /version", () => {
    afterEach(() => {
      delete process.env.RENDER_GIT_COMMIT;
    });

    it("reports RENDER_GIT_COMMIT when set", async () => {
      process.env.RENDER_GIT_COMMIT = "abc123fakesha";
      const versionedApp = await buildApp();

      const res = await versionedApp.inject({ method: "GET", url: "/version" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ commit: "abc123fakesha" });

      await versionedApp.close();
    });

    it("reports commit: null when RENDER_GIT_COMMIT is unset (local/non-Render)", async () => {
      const res = await app.inject({ method: "GET", url: "/version" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ commit: null });
    });
  });

  describe("POST /profiles", () => {
    it("creates a new profile and returns 201", async () => {
      const profile = makeProfile({ id: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockResolvedValue(profile);

      const res = await app.inject({
        method: "POST",
        url: "/profiles",
        payload: { name: "Alice", passphrase: "made-up" },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({ profile, session: { token: expect.any(String), expiresAt: expect.any(Number) } });
      expect(mockProfilesDb.createProfile).toHaveBeenCalledWith("Alice");
    });

    it("returns existing profile (upsert) with 200", async () => {
      const profile = makeProfile({ id: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileByName.mockResolvedValue(profile);

      const res = await app.inject({
        method: "POST",
        url: "/profiles",
        payload: { name: "Alice", passphrase: "made-up" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ profile, session: expect.any(Object) });
      expect(mockProfilesDb.createProfile).not.toHaveBeenCalled();
    });

    it("returns 400 when name is missing", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/profiles",
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });

    it("returns 400 when name is empty string", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/profiles",
        payload: { name: "   ", passphrase: "made-up" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("returns 400 when name exceeds 20 chars", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/profiles",
        payload: { name: "A".repeat(21), passphrase: "made-up" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("returns 500 on DB error", async () => {
      mockProfilesDb.getProfileByName.mockRejectedValue(new Error("DB down"));

      const res = await app.inject({
        method: "POST",
        url: "/profiles",
        payload: { name: "Alice", passphrase: "made-up" },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Internal server error" });
    });

    // #264 — enumeration-via-status-code needs speed to be useful; a
    // per-IP rate limit slows it down. Small max/window via env so these
    // tests don't need 20 real requests to exercise the 429 path.
    describe("rate limit (#264)", () => {
      let limitedApp: FastifyInstance;

      beforeEach(async () => {
        process.env.PROFILES_RATE_LIMIT_MAX = "2";
        process.env.PROFILES_RATE_LIMIT_WINDOW_MS = "60000";
        limitedApp = await buildApp();
      });

      afterEach(async () => {
        await limitedApp.close();
        delete process.env.PROFILES_RATE_LIMIT_MAX;
        delete process.env.PROFILES_RATE_LIMIT_WINDOW_MS;
      });

      it("allows requests up to the configured max", async () => {
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) => makeProfile({ name }));

        const first = await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Alice", passphrase: "made-up" } });
        const second = await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Bob", passphrase: "made-up" } });

        expect(first.statusCode).toBe(201);
        expect(second.statusCode).toBe(201);
      });

      it("returns 429 once the same caller exceeds the configured max", async () => {
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) => makeProfile({ name }));

        await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Alice", passphrase: "made-up" } });
        await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Bob", passphrase: "made-up" } });
        const third = await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Carol", passphrase: "made-up" } });

        expect(third.statusCode).toBe(429);
        expect(third.json()).toEqual({ error: "Too many requests" });
      });

      // The limiter must never inspect the request body, or a 429 becomes
      // a second oracle on top of the one #264 is about (fires differently
      // depending on whether the name being probed would have been
      // allowed). Confirmed here directly: the request that trips the
      // limit is for a name that was never going to be allow-listed
      // (profileAllowlist unset in this test's app, so every name is
      // normally accepted) — it still gets a plain 429, not a 403, proving
      // the limiter decided before the handler ever read `name`.
      it("the 429 fires purely on request count, never on the name's own validity", async () => {
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) => makeProfile({ name }));

        await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Alice", passphrase: "made-up" } });
        await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Bob", passphrase: "made-up" } });
        const third = await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "AnyNameAtAll", passphrase: "made-up" } });

        expect(third.statusCode).toBe(429);
        expect(mockProfilesDb.getProfileByName).not.toHaveBeenCalledWith("AnyNameAtAll");
      });

      it("does not rate-limit other routes", async () => {
        await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Alice", passphrase: "made-up" } });
        await limitedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Bob", passphrase: "made-up" } });

        const health = await limitedApp.inject({ method: "GET", url: "/health" });
        expect(health.statusCode).toBe(200);
      });

      // #279 — trustProxy: true trusted the ENTIRE X-Forwarded-For chain
      // and read the leftmost (caller-supplied) entry, so a caller could
      // reset their own quota just by changing that header — the limiter
      // didn't limit anyone who tried. trustProxy: 1 trusts exactly one
      // hop and reads the RIGHTMOST entry instead, so a caller prepending
      // a new fake leftmost value must NOT get a fresh quota.
      it("changing only the leftmost (caller-supplied) X-Forwarded-For entry does not reset the quota", async () => {
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) => makeProfile({ name }));

        await limitedApp.inject({
          method: "POST", url: "/profiles", payload: { name: "Alice", passphrase: "made-up" },
          headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.42" },
        });
        await limitedApp.inject({
          method: "POST", url: "/profiles", payload: { name: "Bob", passphrase: "made-up" },
          headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.42" },
        });
        // Same rightmost (trusted) entry, different leftmost (attacker-
        // controlled) entry — must still be treated as the same caller.
        const third = await limitedApp.inject({
          method: "POST", url: "/profiles", payload: { name: "Carol", passphrase: "made-up" },
          headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.42" },
        });

        expect(third.statusCode).toBe(429);
      });

      it("a genuinely different rightmost (proxy-appended) entry does get its own quota", async () => {
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) => makeProfile({ name }));

        await limitedApp.inject({
          method: "POST", url: "/profiles", payload: { name: "Alice", passphrase: "made-up" },
          headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.42" },
        });
        await limitedApp.inject({
          method: "POST", url: "/profiles", payload: { name: "Bob", passphrase: "made-up" },
          headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.42" },
        });
        const third = await limitedApp.inject({
          method: "POST", url: "/profiles", payload: { name: "Carol", passphrase: "made-up" },
          headers: { "x-forwarded-for": "9.9.9.9, 198.51.100.7" },
        });

        expect(third.statusCode).toBe(201);
      });

      // Rate-limit key = request.ip. Equivalence with the pre-5.12 numeric
      // `trustProxy: 1` (see trust-proxy-equivalence.test.ts): with no
      // X-Forwarded-For the key is the socket peer, so two different peers
      // get separate quotas and one peer shares its own.
      it("no X-Forwarded-For: the key is the socket peer (distinct peers separate, same peer shared)", async () => {
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) => makeProfile({ name }));
        const post = (peer: string, name: string) =>
          limitedApp.inject({ method: "POST", url: "/profiles", payload: { name, passphrase: "made-up" }, remoteAddress: peer });

        expect((await post("10.0.0.5", "A1")).statusCode).toBe(201);
        expect((await post("10.0.0.5", "A2")).statusCode).toBe(201);
        expect((await post("10.0.0.5", "A3")).statusCode).toBe(429);
        expect((await post("10.0.0.6", "B1")).statusCode).toBe(201);
      });

      it("a long spoofed X-Forwarded-For chain still keys on the rightmost entry only", async () => {
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) => makeProfile({ name }));
        const post = (xff: string, name: string) =>
          limitedApp.inject({ method: "POST", url: "/profiles", payload: { name, passphrase: "made-up" }, headers: { "x-forwarded-for": xff } });

        expect((await post("1.1.1.1, 2.2.2.2, 3.3.3.3, 203.0.113.42", "A1")).statusCode).toBe(201);
        expect((await post("4.4.4.4, 5.5.5.5, 6.6.6.6, 7.7.7.7, 203.0.113.42", "A2")).statusCode).toBe(201);
        expect((await post("8.8.8.8, 203.0.113.42", "A3")).statusCode).toBe(429);
      });
    });
  });

  describe("sign-in and tickets", () => {
    const signIn = (payload: object) => app.inject({ method: "POST", url: "/profiles", payload });
    const exchange = (token: string) =>
      app.inject({ method: "POST", url: "/sessions/ticket", headers: { authorization: `Bearer ${token}` } });

    it("requires a passphrase", async () => {
      expect((await signIn({ name: "Alice" })).statusCode).toBe(400);
      expect(mockProfilesDb.getProfileByName).not.toHaveBeenCalled();
    });

    it("never changes a name to make it match", async () => {
      expect((await signIn({ name: " Alice ", passphrase: "made-up" })).statusCode).toBe(400);
      expect(mockInvitations.verifyInvitation).not.toHaveBeenCalled();
    });

    it("reads and creates nothing for a failed sign-in", async () => {
      mockInvitations.verifyInvitation.mockResolvedValue(null);

      const res = await signIn({ name: "Alice", passphrase: "made-up" });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "Sign-in failed" });
      expect(mockProfilesDb.getProfileByName).not.toHaveBeenCalled();
      expect(mockProfilesDb.createProfile).not.toHaveBeenCalled();
    });

    it.each([
      ["the session key", () => vi.stubEnv("GAME_SESSION_SECRET", "")],
      ["a usable session key", () => vi.stubEnv("GAME_SESSION_SECRET", "too-short")],
      ["invitations", () => {
        mockInvitations.verifyInvitation.mockRejectedValue(new invitations.InvitationConfigError());
      }],
    ])("is unavailable, not name-only, without %s", async (_, remove) => {
      remove();

      const res = await signIn({ name: "Alice", passphrase: "made-up" });

      expect(res.statusCode).toBe(503);
      expect(mockProfilesDb.createProfile).not.toHaveBeenCalled();
    });

    it("exchanges a session for a ticket", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });

      const res = await exchange(sessionTokenFor("prof-1", "Alice", "rev"));

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ticket: expect.any(String), profileId: "prof-1" });
    });

    it("gives no ticket for a ticket, a replaced invitation or nothing", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      expect((await exchange(ticketFor("prof-1", "Alice", "rev"))).statusCode).toBe(401);
      expect((await exchange("")).statusCode).toBe(401);
      const session = sessionTokenFor("prof-1", "Alice", "rev");
      mockInvitations.currentRevision.mockReturnValue("replaced");
      expect((await exchange(session)).statusCode).toBe(401);
    });

    it.each(["/profiles/prof-1", "/profiles/prof-1/mission-outcomes", "/games/ABCD"])(
      "reads %s with a ticket only",
      async (url) => {
        mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
        const session = `Bearer ${sessionTokenFor("prof-1", "Alice", "rev")}`;

        for (const request of [
          { url: `${url}?profileId=prof-1&name=Alice` },
          { url, headers: { authorization: session } },
        ]) {
          expect((await app.inject({ method: "GET", ...request })).statusCode).toBe(401);
        }
      },
    );
  });

  describe("GET /profiles/:id/mission-outcomes", () => {
    const mockOutcomesDb = vi.mocked(outcomesDb);

    // #222 — own-profile only, same #194 pattern as GET /profiles/:id below:
    // this route composed with a known profileId into a full mission-history
    // leak with no auth check at all.
    it("returns the profile's outcomes ordered by mission when the caller authenticates as that profile", async () => {
      const profile = makeProfile({ id: "prof-1", name: "Alice" });
      const outcomes = [
        { profileId: "prof-1", mission: 1, outcome: "won" as const, updatedAt: "2026-07-24T00:00:00Z" },
        { profileId: "prof-1", mission: 2, outcome: "lost" as const, updatedAt: "2026-07-24T00:00:00Z" },
      ];
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileById.mockResolvedValue(profile);
      mockOutcomesDb.getMissionOutcomesByProfileId.mockResolvedValue(outcomes);

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1/mission-outcomes", headers: signedIn() });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ outcomes });
      expect(mockOutcomesDb.getMissionOutcomesByProfileId).toHaveBeenCalledWith("prof-1");
    });

    it("returns an empty array for a profile with no recorded outcomes", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileById.mockResolvedValue(makeProfile({ id: "prof-1" }));
      mockOutcomesDb.getMissionOutcomesByProfileId.mockResolvedValue([]);

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1/mission-outcomes", headers: signedIn() });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ outcomes: [] });
    });

    it("returns 401 when no auth credential is presented", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue(null);

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1/mission-outcomes" });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "Authentication required" });
      expect(mockProfilesDb.getProfileById).not.toHaveBeenCalled();
      expect(mockOutcomesDb.getMissionOutcomesByProfileId).not.toHaveBeenCalled();
    });

    it("returns 403 when the caller authenticates as a different profile", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-2", name: "Bob" });

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1/mission-outcomes", headers: signedIn() });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "Forbidden" });
      expect(mockProfilesDb.getProfileById).not.toHaveBeenCalled();
      expect(mockOutcomesDb.getMissionOutcomesByProfileId).not.toHaveBeenCalled();
    });

    it("returns 404 for an unknown profile", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "nope", name: "Ghost" });
      mockProfilesDb.getProfileById.mockResolvedValue(null);

      const res = await app.inject({ method: "GET", url: "/profiles/nope/mission-outcomes", headers: signedIn() });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Profile not found" });
    });

    it("returns 500 on DB error", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileById.mockResolvedValue(makeProfile({ id: "prof-1" }));
      mockOutcomesDb.getMissionOutcomesByProfileId.mockRejectedValue(new Error("DB down"));

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1/mission-outcomes", headers: signedIn() });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Internal server error" });
    });
  });

  describe("GET /profiles/:id", () => {
    it("returns the profile when the caller authenticates as that profile", async () => {
      const profile = makeProfile({ id: "prof-1", name: "Alice" });
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileById.mockResolvedValue(profile);

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1", headers: signedIn() });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ profile });
      expect(mockProfilesDb.getProfileById).toHaveBeenCalledWith("prof-1");
      expect(mockWsAuth.authenticateProfile).toHaveBeenCalledWith("prof-1", "Alice");
    });

    it("returns 401 when no auth credential is presented", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue(null);

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1" });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "Authentication required" });
      expect(mockProfilesDb.getProfileById).not.toHaveBeenCalled();
    });

    it("returns 403 when the caller authenticates as a different profile", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-2", name: "Bob" });

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1", headers: signedIn() });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "Forbidden" });
      expect(mockProfilesDb.getProfileById).not.toHaveBeenCalled();
    });

    it("returns 404 when the profile does not exist", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "nonexistent", name: "Ghost" });
      mockProfilesDb.getProfileById.mockResolvedValue(null);

      const res = await app.inject({ method: "GET", url: "/profiles/nonexistent", headers: signedIn() });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Profile not found" });
    });

    it("returns 500 on DB error", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileById.mockRejectedValue(new Error("DB down"));

      const res = await app.inject({ method: "GET", url: "/profiles/prof-1", headers: signedIn() });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Internal server error" });
    });
  });

  describe("GET /games/:joinCode", () => {
    it("returns the game and its players when the caller is a seated player", async () => {
      const game = makeGame({ id: "g1", joinCode: "ABCD" });
      const players = [makePlayer({ id: "p1", gameId: "g1" }), makePlayer({ id: "p2", gameId: "g1" })];
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
      mockPlayersDb.getPlayerProfileIdsByGameId.mockResolvedValue(["prof-1", "prof-2"]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);

      const res = await app.inject({ method: "GET", url: "/games/ABCD", headers: signedIn() });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ game, players });
      expect(mockPlayersDb.getPlayersByGameId).toHaveBeenCalledWith("g1");
    });

    it("returns 401 when no auth credential is presented", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue(null);

      const res = await app.inject({ method: "GET", url: "/games/ABCD" });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "Authentication required" });
      expect(mockGamesDb.getGameByJoinCode).not.toHaveBeenCalled();
    });

    it("returns 403 when the caller is authenticated but not seated in this game", async () => {
      const game = makeGame({ id: "g1", joinCode: "ABCD" });
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-3", name: "Mallory" });
      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
      mockPlayersDb.getPlayerProfileIdsByGameId.mockResolvedValue(["prof-1", "prof-2"]);

      const res = await app.inject({ method: "GET", url: "/games/ABCD", headers: signedIn() });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "Forbidden" });
      expect(mockPlayersDb.getPlayersByGameId).not.toHaveBeenCalled();
    });

    it("returns 404 when the game does not exist", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockGamesDb.getGameByJoinCode.mockResolvedValue(null);

      const res = await app.inject({ method: "GET", url: "/games/XXXX", headers: signedIn() });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Game not found" });
    });

    it("returns 500 on DB error", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockGamesDb.getGameByJoinCode.mockRejectedValue(new Error("DB down"));

      const res = await app.inject({ method: "GET", url: "/games/ABCD", headers: signedIn() });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Internal server error" });
    });
  });

  describe("POST /dev/seed", () => {
    let seedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      seedApp = await buildApp();
    });

    afterEach(async () => {
      await seedApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    it("creates a 4-player seeded game left in setup status, without completing setup (real opening flow)", async () => {
      const game = makeGame({ id: "g1", joinCode: "DEVGAME" });
      const player = makePlayer({ id: "p1", gameId: "g1" });
      const startedGame = { ...game, status: "setup" as const };
      const mockPlayers = [player, makePlayer({ id: "p2" }), makePlayer({ id: "p3" }), makePlayer({ id: "p4" })];

      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockImplementation(async (name: string) =>
        makeProfile({ id: `prof-${name.toLowerCase()}`, name }));
      mockEngine.createGame.mockResolvedValue({ game, player });
      mockEngine.joinGame.mockResolvedValue({ game, player: mockPlayers[1], players: mockPlayers.slice(0, 2) });
      mockEngine.startGame.mockResolvedValue({ game: startedGame, players: mockPlayers, wires: [] });

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        joinCode: "DEVGAME",
        profileId: "prof-dev",
        playerName: "Dev",
        mission: 1,
        players: [
          { name: "Dev", profileId: "prof-dev" },
          { name: "Alice", profileId: "prof-alice" },
          { name: "Bob", profileId: "prof-bob" },
          { name: "Carol", profileId: "prof-carol" },
        ],
      });
      expect(mockEngine.createGame).toHaveBeenCalledWith("Dev", "wire-game", 5, "prof-dev", "dev_seed");
      expect(mockEngine.joinGame).toHaveBeenCalledTimes(3);
      expect(mockEngine.joinGame).toHaveBeenCalledWith("DEVGAME", "Alice", "prof-alice");
      expect(mockEngine.joinGame).toHaveBeenCalledWith("DEVGAME", "Bob", "prof-bob");
      expect(mockEngine.joinGame).toHaveBeenCalledWith("DEVGAME", "Carol", "prof-carol");
      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p1", 1);
      expect(mockEngine.completeSetup).not.toHaveBeenCalled();
      expect(mockPlayersDb.getPlayersByGameId).not.toHaveBeenCalled();
      expect(mockWiresDb.getWiresByPlayerId).not.toHaveBeenCalled();
    });

    it("accepts a mission param and seeds that mission", async () => {
      const game = makeGame({ id: "g1", joinCode: "DEVGAME" });
      const player = makePlayer({ id: "p1", gameId: "g1" });
      const startedGame = { ...game, status: "setup" as const };

      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockImplementation(async (name: string) =>
        makeProfile({ id: `prof-${name.toLowerCase()}`, name }));
      mockEngine.createGame.mockResolvedValue({ game, player });
      mockEngine.joinGame.mockResolvedValue({ game, player, players: [player] });
      mockEngine.startGame.mockResolvedValue({ game: startedGame, players: [player], wires: [] });

      const res = await seedApp.inject({
        method: "POST", url: "/dev/seed",
        payload: { mission: 5 },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ mission: 5 });
      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p1", 5);
    });

    it.each([
      { mission: 0, label: "below range" },
      { mission: 9, label: "above range" },
      { mission: 1.5, label: "non-integer" },
      { mission: "five", label: "non-number" },
    ])("returns 400 for invalid mission ($label)", async ({ mission }) => {
      const res = await seedApp.inject({
        method: "POST", url: "/dev/seed",
        payload: { mission },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "mission must be an integer between 1 and 8" });
    });

    it("reuses existing profiles by name instead of creating duplicates", async () => {
      const game = makeGame({ id: "g1", joinCode: "DEVGAME" });
      const player = makePlayer({ id: "p1", gameId: "g1" });
      const startedGame = { ...game, status: "setup" as const };

      mockProfilesDb.getProfileByName.mockImplementation(async (name: string) =>
        makeProfile({ id: `prof-${name.toLowerCase()}`, name }));
      mockEngine.createGame.mockResolvedValue({ game, player });
      mockEngine.joinGame.mockResolvedValue({ game, player, players: [player] });
      mockEngine.startGame.mockResolvedValue({ game: startedGame, players: [player], wires: [] });

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed" });

      expect(res.statusCode).toBe(200);
      expect(mockProfilesDb.createProfile).not.toHaveBeenCalled();
    });

    it("returns 500 on error", async () => {
      mockProfilesDb.getProfileByName.mockRejectedValue(new Error("DB down"));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed" });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Seed failed" });
    });

    // #270 — /dev/seed used to always create all 4 (Dev/Alice/Bob/Carol),
    // so 2p/3p rules (stand allocation, detonator max) were unverifiable by
    // hand. playerCount seeds only the first N of DEV_SEED_NAMES.
    //
    // #435 — the dedicated playerCount:2 case that used to live here is
    // gone: wire-game's registry floor is now 3 (2-player path parked, not
    // deleted — see game-registry.ts), so playerCount:2 is a rejected
    // below-range value now, covered by the invalid-playerCount table
    // below rather than a seeds-successfully case. playerCount:3 (next)
    // demonstrates "seeds only the first N" at the new floor instead.
    it("with playerCount: 3, seeds Dev, Alice, and Bob", async () => {
      const game = makeGame({ id: "g1", joinCode: "DEVGAME" });
      const player = makePlayer({ id: "p1", gameId: "g1", name: "Dev" });
      const startedGame = { ...game, status: "setup" as const };

      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockImplementation(async (name: string) =>
        makeProfile({ id: `prof-${name.toLowerCase()}`, name }));
      mockEngine.createGame.mockResolvedValue({ game, player });
      mockEngine.joinGame.mockResolvedValue({ game, player, players: [player] });
      mockEngine.startGame.mockResolvedValue({ game: startedGame, players: [player], wires: [] });

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed", payload: { playerCount: 3 } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        players: [
          { name: "Dev", profileId: "prof-dev" },
          { name: "Alice", profileId: "prof-alice" },
          { name: "Bob", profileId: "prof-bob" },
        ],
      });
      expect(mockEngine.joinGame).toHaveBeenCalledTimes(2);
      expect(mockEngine.joinGame).not.toHaveBeenCalledWith("DEVGAME", "Carol", expect.anything());
    });

    // #370 — the bound is read off the registry per game type. #435 raised
    // wire-game's range to 3-5 (was 2-4): 2 is now below range (the parked
    // floor) and 5 is now valid, so `playerCount: 6` is what proves the
    // ceiling, not 5.
    it.each([
      { playerCount: 2, label: "below range" },
      { playerCount: 6, label: "above range" },
      { playerCount: 2.5, label: "non-integer" },
      { playerCount: "two", label: "non-number" },
    ])("returns 400 for invalid playerCount ($label)", async ({ playerCount }) => {
      const res = await seedApp.inject({ method: "POST", url: "/dev/seed", payload: { playerCount } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "playerCount must be an integer between 3 and 5 for wire-game" });
    });

    // #370 — Flip dev seeding. The engine (#360) is not a server dependency
    // yet, so these cover the parts that exist: game-type plumbing, the
    // per-game player range, and scenario validation. The seed itself
    // deliberately 503s rather than quietly falling back to a wire game.
    describe("gameType: flip (#370)", () => {
      it("defaults to wire-game when gameType is absent, so existing callers are unaffected", async () => {
        const game = makeGame({ id: "g1", joinCode: "DEVGAME" });
        const player = makePlayer({ id: "p1", gameId: "g1" });
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) =>
          makeProfile({ id: `prof-${name.toLowerCase()}`, name }));
        mockEngine.createGame.mockResolvedValue({ game, player });
        mockEngine.joinGame.mockResolvedValue({ game, player, players: [player] });
        mockEngine.startGame.mockResolvedValue({ game: { ...game, status: "setup" as const }, players: [player], wires: [] });

        const res = await seedApp.inject({ method: "POST", url: "/dev/seed", payload: { mission: 2 } });

        expect(res.statusCode).toBe(200);
        expect(mockEngine.createGame).toHaveBeenCalledWith("Dev", "wire-game", 5, "prof-dev", "dev_seed");
      });

      it("rejects an unknown gameType and creates nothing", async () => {
        const res = await seedApp.inject({
          method: "POST", url: "/dev/seed", payload: { gameType: "checkers" },
        });

        expect(res.statusCode).toBe(400);
        expect(res.json().error).toContain("gameType must be one of");
        expect(mockEngine.createGame).not.toHaveBeenCalled();
      });

      // Seeds a Flip room the way the endpoint does: one createGame, then a
      // joinGame per additional seat, each returning a distinct player id so
      // the built state has unique seats.
      const mockFlipSeed = () => {
        const game = makeGame({ id: "g1", joinCode: "FLIPME", gameType: "flip" });
        let seat = 0;
        mockProfilesDb.getProfileByName.mockResolvedValue(null);
        mockProfilesDb.createProfile.mockImplementation(async (name: string) =>
          makeProfile({ id: `prof-${name.toLowerCase()}`, name }));
        mockEngine.createGame.mockResolvedValue({ game, player: makePlayer({ id: "p0", gameId: "g1" }) });
        mockEngine.joinGame.mockImplementation(async () => {
          seat += 1;
          return { game, player: makePlayer({ id: `p${seat}`, gameId: "g1" }), players: [] };
        });
        return game;
      };

      // The dev door deliberately reaches registered-but-unavailable games —
      // flip ships available: false, so create_game refuses it and /dev is
      // the only way to a Flip table at all.
      it("seeds a flip room even though flip is not available for create_game", async () => {
        mockFlipSeed();

        const res = await seedApp.inject({
          method: "POST", url: "/dev/seed", payload: { gameType: "flip" },
        });

        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ gameType: "flip", joinCode: "FLIPME", scenario: null });
        expect(mockEngine.createGame).toHaveBeenCalledWith("Dev", "flip", 5, "prof-dev", "dev_seed");
      });

      // Mid-round with the deal already done, so there is something to drive
      // immediately — that is the whole point of the seed (#370).
      it("persists engine state and leaves the room active with a turn in progress", async () => {
        mockFlipSeed();

        const res = await seedApp.inject({
          method: "POST", url: "/dev/seed", payload: { gameType: "flip" },
        });

        expect(res.statusCode).toBe(200);
        expect(mockGamesDb.updateGameStatus).toHaveBeenCalledWith("g1", "active");
        expect(mockFlipGamesDb.saveFlipGameState).toHaveBeenCalledTimes(1);

        const [gameId, state] = mockFlipGamesDb.saveFlipGameState.mock.calls[0];
        expect(gameId).toBe("g1");
        // #400 — a real deal can pause on a drawn action card, or (rarely)
        // end the round outright, so the phase is no longer fixed. What must
        // hold is that a coherent live-or-just-finished round was persisted.
        expect(["round-in-progress", "awaiting-round-start", "game-over"]).toContain(
          (state as { phase: string }).phase,
        );
      });

      // #400 — the regression. A plain seed used to build a round-in-progress
      // state with NO hands: a live round where nobody had been dealt in,
      // which normal play cannot produce. The assertion above passed anyway
      // because it only checked the phase, which is why this slipped through —
      // so these check the cards, not the label.
      describe("plain seed deals the opening round (#400)", () => {
        const savedState = () =>
          mockFlipGamesDb.saveFlipGameState.mock.calls[0][1] as {
            players: { id: string; hand: unknown[]; status: string }[];
            shoe: unknown[];
            discard: unknown[];
            dealQueue: unknown[] | null;
            pendingAction: unknown | null;
            turnPlayerId: string | null;
            dealerIndex: number;
            roundNumber: number;
            phase: string;
          };

        it.each([3, 4, 5])("deals the opening round at %i seats", async (playerCount) => {
          mockFlipSeed();

          const res = await seedApp.inject({
            method: "POST", url: "/dev/seed", payload: { gameType: "flip", playerCount },
          });

          expect(res.statusCode).toBe(200);
          const state = savedState();
          expect(state.players).toHaveLength(playerCount);

          // Cards actually left the shoe — the decisive check, and the one
          // the bug fails outright: it dealt nothing at all.
          //
          // Not `<= 94 - playerCount`, because the opening deal legitimately
          // PAUSES if it turns up a Freeze or Flip 3: the flipper owes a
          // target choice before the remaining seats are dealt in. Repeated
          // runs proved that real (a 5-seat deal stopping after 4 cards).
          // Per-hand assertions are flaky for the same family of reasons — a
          // discarded Freeze can leave its flipper empty-handed and still
          // active. What is always true is that the deal started.
          expect(state.shoe.length).toBeLessThan(94);

          // Deck conservation across the deal, however far it got.
          const held = state.players.reduce((n, p) => n + p.hand.length, 0);
          expect(state.shoe.length + held + state.discard.length).toBe(94);

          // Once the deal has fully run and nothing is pending, every active
          // seat must hold cards — the bug's exact signature.
          if (state.dealQueue === null && state.pendingAction === null) {
            for (const player of state.players) {
              if (player.status === "active") expect(player.hand.length).toBeGreaterThan(0);
            }
          }
        });

        it("draws those cards from the shoe rather than inventing them", async () => {
          mockFlipSeed();

          await seedApp.inject({
            method: "POST", url: "/dev/seed", payload: { gameType: "flip", playerCount: 4 } });

          const state = savedState();
          const held = state.players.reduce((n, p) => n + p.hand.length, 0);
          // Deck conservation: every card is in the shoe, a hand, or the
          // discard — nothing invented, nothing lost.
          expect(state.shoe.length + held + state.discard.length).toBe(94);
        });

        // #416 — the seed reports who is dealing. It used to be inferable
        // (seat 0, because the seed built state directly); #400 routed the
        // plain seed through the real path, where the engine picks the first
        // dealer at random. Callers must be told rather than assume — an E2E
        // that assumed seat 0 went 50% flaky at two players.
        it("reports the dealer by id and name", async () => {
          mockFlipSeed();

          const res = await seedApp.inject({
            method: "POST", url: "/dev/seed", payload: { gameType: "flip", playerCount: 4 } });

          expect(res.statusCode).toBe(200);
          const body = res.json();
          const state = savedState();
          const dealerSeat = state.players[state.dealerIndex]!;

          expect(body.dealerId).toBe(dealerSeat.id);
          expect(body.dealerName).toBeTruthy();
          // It must name a seat that actually exists in the response roster.
          expect(body.players.map((p: { name: string }) => p.name)).toContain(body.dealerName);
        });

        it("reports a dealer for a scenario seed too", async () => {
          mockFlipSeed();

          const res = await seedApp.inject({
            method: "POST", url: "/dev/seed",
            payload: { gameType: "flip", playerCount: 3, scenario: "flip7-ready" },
          });

          expect(res.json().dealerId).toBeTruthy();
          expect(res.json().dealerName).toBeTruthy();
        });

        it("starts the round at round 1 with the turn on a real seat", async () => {
          mockFlipSeed();

          await seedApp.inject({ method: "POST", url: "/dev/seed", payload: { gameType: "flip" } });

          const state = savedState();
          expect(state.roundNumber).toBe(1);
          expect(state.phase).toBe("round-in-progress");
          expect(state.players.map((p) => p.id)).toContain(state.turnPlayerId);
        });

        // Play begins to the dealer's left — but only "the first ACTIVE seat
        // from there", because the opening deal can freeze or bust the seat
        // immediately left of the dealer before anyone acts. Asserting the
        // exact seat was flaky for that reason.
        it("puts the turn on an active seat at or after the dealer's left", async () => {
          mockFlipSeed();

          await seedApp.inject({
            method: "POST", url: "/dev/seed", payload: { gameType: "flip", playerCount: 4 } });

          const state = savedState();

          // The round can be over already if the deal itself froze or busted
          // everyone — rare, but it happened across repeated runs, and then
          // turnPlayerId is legitimately null. Only assert while it is live.
          if (state.phase !== "round-in-progress") {
            expect(state.turnPlayerId).toBeNull();
            return;
          }

          const turnSeat = state.players.find((p) => p.id === state.turnPlayerId);
          expect(turnSeat).toBeDefined();
          expect(turnSeat!.status).toBe("active");

          // The dealer acts last, so while any other seat is still active the
          // turn is never theirs at the start of a round.
          const othersActive = state.players.some(
            (p, i) => i !== state.dealerIndex && p.status === "active",
          );
          if (othersActive) {
            expect(state.turnPlayerId).not.toBe(state.players[state.dealerIndex]!.id);
          }
        });

        // The scenarios supply their own exact hands and shoe by design and
        // must NOT be re-dealt on top.
        it("leaves flip7-ready's documented hand exactly as specified", async () => {
          mockFlipSeed();

          await seedApp.inject({
            method: "POST", url: "/dev/seed",
            payload: { gameType: "flip", playerCount: 3, scenario: "flip7-ready" },
          });

          const state = savedState();
          const hands = state.players.map((p) => p.hand.length).sort();
          // One seat holds the six unique numbers; the others hold nothing.
          expect(hands).toEqual([0, 0, 6]);
        });
      });

      it.each([3, 4, 5])("seeds flip at %i players, every seat with a real profile", async (playerCount) => {
        mockFlipSeed();

        const res = await seedApp.inject({
          method: "POST", url: "/dev/seed", payload: { gameType: "flip", playerCount },
        });

        expect(res.statusCode).toBe(200);
        expect(res.json().players).toHaveLength(playerCount);
        for (const seat of res.json().players) {
          expect(seat.profileId).toBeTruthy();
        }
        const [, state] = mockFlipGamesDb.saveFlipGameState.mock.calls[0];
        expect((state as { players: unknown[] }).players).toHaveLength(playerCount);
      });

      it("accepts `players` as an alias for playerCount, as #370 names it", async () => {
        mockFlipSeed();

        const res = await seedApp.inject({
          method: "POST", url: "/dev/seed", payload: { gameType: "flip", players: 5 },
        });

        expect(res.statusCode).toBe(200);
        expect(res.json().players).toHaveLength(5);
      });

      // #436 — the floor moved from 2 to 3, so 2 joins 1 and 6 as rejected.
      it.each([1, 2, 6])("returns 400 for a flip playerCount of %i", async (playerCount) => {
        const res = await seedApp.inject({
          method: "POST", url: "/dev/seed", payload: { gameType: "flip", playerCount },
        });

        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({
          error: "playerCount must be an integer between 3 and 5 for flip",
        });
      });

      it("seeds every catalogued scenario in one action", async () => {
        for (const scenario of FLIP_SCENARIOS) {
          mockFlipGamesDb.saveFlipGameState.mockClear();
          mockFlipSeed();

          const res = await seedApp.inject({
            method: "POST", url: "/dev/seed", payload: { gameType: "flip", scenario: scenario.name },
          });

          expect(res.statusCode).toBe(200);
          expect(res.json()).toMatchObject({ scenario: scenario.name });
          expect(mockFlipGamesDb.saveFlipGameState).toHaveBeenCalledTimes(1);
        }
      });

      it("rejects an unknown scenario name", async () => {
        const res = await seedApp.inject({
          method: "POST", url: "/dev/seed", payload: { gameType: "flip", scenario: "flip9-ready" },
        });

        expect(res.statusCode).toBe(400);
        expect(res.json().error).toContain("scenario must be one of");
      });
    });
  });

  // #370 — the /dev UI reads this to render the stacked-deck buttons, so it
  // has to list every scenario the seed endpoint will accept. Asserting the
  // two against each other is what stops the catalogue and the validator
  // drifting apart.
  describe("GET /dev/flip-scenarios", () => {
    let seedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      seedApp = await buildApp();
    });

    afterEach(async () => {
      await seedApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    it("lists all eight scenarios from #370, each with a summary", async () => {
      const res = await seedApp.inject({ method: "GET", url: "/dev/flip-scenarios" });

      expect(res.statusCode).toBe(200);
      const names = res.json().scenarios.map((s: { name: string }) => s.name);
      expect(names).toEqual([
        "flip7-ready",
        "flip3-bust",
        "flip3-nested",
        "flip3-freeze",
        "second-chance-save",
        "second-chance-midflip3",
        "deck-exhaustion",
        "near-200",
      ]);
      for (const scenario of res.json().scenarios) {
        expect(scenario.summary).toBeTruthy();
        expect(scenario.exercises).toBeTruthy();
      }
    });

    it("is not reachable without the dev gate", async () => {
      const res = await app.inject({ method: "GET", url: "/dev/flip-scenarios" });
      expect(res.statusCode).toBe(404);
    });
  });

  describe("POST /dev/reveal-all-tokens", () => {
    let seedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      seedApp = await buildApp();
    });

    afterEach(async () => {
      await seedApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    it("completes setup and backfills a token for every tokenless wire on a 'setup' game", async () => {
      const setupGame = makeGame({ id: "g1", joinCode: "DEVGAME", status: "setup" });
      const activeGame = { ...setupGame, status: "active" as const };
      const players = [makePlayer({ id: "p1", gameId: "g1" }), makePlayer({ id: "p2", gameId: "g1" })];
      const wireWithToken = makeWire({ id: "w1", gameId: "g1", value: "3", status: "hidden" });
      const wireWithoutToken = makeWire({ id: "w2", gameId: "g1", value: "5", status: "hidden" });

      mockGamesDb.getGameByJoinCode.mockResolvedValue(setupGame);
      mockEngine.completeSetup.mockResolvedValue(activeGame);
      mockWiresDb.getWiresByGameId.mockResolvedValue([wireWithToken, wireWithoutToken]);
      mockTokensDb.getInfoTokensByGameId.mockResolvedValue([
        { id: "t1", gameId: "g1", wireId: "w1", value: "3", placedAt: "2026-01-01T00:00:00Z" },
      ]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);
      mockTokensDb.createInfoToken.mockResolvedValue({ id: "t2", gameId: "g1", wireId: "w2", value: "5", placedAt: "2026-01-01T00:00:00Z" });

      const res = await seedApp.inject({ method: "POST", url: "/dev/reveal-all-tokens", payload: { joinCode: "DEVGAME" } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ joinCode: "DEVGAME", tokensCreated: 1, game: activeGame });
      expect(mockEngine.completeSetup).toHaveBeenCalledWith("g1");
      expect(mockTokensDb.createInfoToken).toHaveBeenCalledTimes(1);
      expect(mockTokensDb.createInfoToken).toHaveBeenCalledWith("g1", "w2", "5", true);
      expect(mockStateBroadcaster.broadcastGameState).toHaveBeenCalledWith("g1", activeGame);
    });

    it("skips completeSetup for a game already 'active', still backfilling missing tokens", async () => {
      const activeGame = makeGame({ id: "g1", joinCode: "DEVGAME", status: "active" });
      const wireWithoutToken = makeWire({ id: "w1", gameId: "g1", value: "2", status: "hidden" });

      mockGamesDb.getGameByJoinCode.mockResolvedValue(activeGame);
      mockWiresDb.getWiresByGameId.mockResolvedValue([wireWithoutToken]);
      mockTokensDb.getInfoTokensByGameId.mockResolvedValue([]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([]);
      mockTokensDb.createInfoToken.mockResolvedValue({ id: "t1", gameId: "g1", wireId: "w1", value: "2", placedAt: "2026-01-01T00:00:00Z" });

      const res = await seedApp.inject({ method: "POST", url: "/dev/reveal-all-tokens", payload: { joinCode: "DEVGAME" } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tokensCreated: 1 });
      expect(mockEngine.completeSetup).not.toHaveBeenCalled();
    });

    it("skips wires that are already cut/revealed with no value to token", async () => {
      const activeGame = makeGame({ id: "g1", joinCode: "DEVGAME", status: "active" });
      const cutWire = makeWire({ id: "w1", gameId: "g1", value: null as unknown as string, status: "cut" });

      mockGamesDb.getGameByJoinCode.mockResolvedValue(activeGame);
      mockWiresDb.getWiresByGameId.mockResolvedValue([cutWire]);
      mockTokensDb.getInfoTokensByGameId.mockResolvedValue([]);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([]);

      const res = await seedApp.inject({ method: "POST", url: "/dev/reveal-all-tokens", payload: { joinCode: "DEVGAME" } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tokensCreated: 0 });
      expect(mockTokensDb.createInfoToken).not.toHaveBeenCalled();
    });

    it("returns 400 when joinCode is missing", async () => {
      const res = await seedApp.inject({ method: "POST", url: "/dev/reveal-all-tokens", payload: {} });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "joinCode is required" });
    });

    it("returns 404 when the game does not exist", async () => {
      mockGamesDb.getGameByJoinCode.mockResolvedValue(null);
      const res = await seedApp.inject({ method: "POST", url: "/dev/reveal-all-tokens", payload: { joinCode: "NOPE" } });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Game not found" });
    });

    it.each(["waiting", "won", "lost"] as const)("returns 400 for a game in '%s' status", async (status) => {
      mockGamesDb.getGameByJoinCode.mockResolvedValue(makeGame({ id: "g1", joinCode: "DEVGAME", status }));
      const res = await seedApp.inject({ method: "POST", url: "/dev/reveal-all-tokens", payload: { joinCode: "DEVGAME" } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: `Cannot reveal tokens for a game in '${status}' status` });
    });

    it("returns 500 on error", async () => {
      mockGamesDb.getGameByJoinCode.mockRejectedValue(new Error("DB down"));
      const res = await seedApp.inject({ method: "POST", url: "/dev/reveal-all-tokens", payload: { joinCode: "DEVGAME" } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Reveal failed" });
    });
  });

  describe("POST /dev/hide-dev-tokens", () => {
    let seedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      seedApp = await buildApp();
    });

    afterEach(async () => {
      await seedApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    it("removes only dev-created tokens and broadcasts the updated state", async () => {
      const activeGame = makeGame({ id: "g1", joinCode: "DEVGAME", status: "active" });
      const players = [makePlayer({ id: "p1", gameId: "g1" }), makePlayer({ id: "p2", gameId: "g1" })];

      mockGamesDb.getGameByJoinCode.mockResolvedValue(activeGame);
      mockTokensDb.deleteDevInfoTokensByGameId.mockResolvedValue(3);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);

      const res = await seedApp.inject({ method: "POST", url: "/dev/hide-dev-tokens", payload: { joinCode: "DEVGAME" } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ joinCode: "DEVGAME", tokensRemoved: 3, game: activeGame });
      expect(mockTokensDb.deleteDevInfoTokensByGameId).toHaveBeenCalledWith("g1");
      expect(mockStateBroadcaster.broadcastGameState).toHaveBeenCalledWith("g1", activeGame);
    });

    it("succeeds with tokensRemoved: 0 when no dev-created tokens exist (gameplay tokens survive)", async () => {
      const activeGame = makeGame({ id: "g1", joinCode: "DEVGAME", status: "active" });

      mockGamesDb.getGameByJoinCode.mockResolvedValue(activeGame);
      mockTokensDb.deleteDevInfoTokensByGameId.mockResolvedValue(0);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([]);

      const res = await seedApp.inject({ method: "POST", url: "/dev/hide-dev-tokens", payload: { joinCode: "DEVGAME" } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tokensRemoved: 0 });
    });

    it("works on a 'setup' game without touching setup completion", async () => {
      const setupGame = makeGame({ id: "g1", joinCode: "DEVGAME", status: "setup" });

      mockGamesDb.getGameByJoinCode.mockResolvedValue(setupGame);
      mockTokensDb.deleteDevInfoTokensByGameId.mockResolvedValue(1);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue([]);

      const res = await seedApp.inject({ method: "POST", url: "/dev/hide-dev-tokens", payload: { joinCode: "DEVGAME" } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tokensRemoved: 1 });
      expect(mockEngine.completeSetup).not.toHaveBeenCalled();
    });

    it("returns 400 when joinCode is missing", async () => {
      const res = await seedApp.inject({ method: "POST", url: "/dev/hide-dev-tokens", payload: {} });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "joinCode is required" });
    });

    it("returns 404 when the game does not exist", async () => {
      mockGamesDb.getGameByJoinCode.mockResolvedValue(null);
      const res = await seedApp.inject({ method: "POST", url: "/dev/hide-dev-tokens", payload: { joinCode: "NOPE" } });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Game not found" });
    });

    it.each(["waiting", "won", "lost"] as const)("returns 400 for a game in '%s' status", async (status) => {
      mockGamesDb.getGameByJoinCode.mockResolvedValue(makeGame({ id: "g1", joinCode: "DEVGAME", status }));
      const res = await seedApp.inject({ method: "POST", url: "/dev/hide-dev-tokens", payload: { joinCode: "DEVGAME" } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: `Cannot hide tokens for a game in '${status}' status` });
    });

    it("returns 500 on error", async () => {
      mockGamesDb.getGameByJoinCode.mockRejectedValue(new Error("DB down"));
      const res = await seedApp.inject({ method: "POST", url: "/dev/hide-dev-tokens", payload: { joinCode: "DEVGAME" } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Hide failed" });
    });
  });

  describe("POST /dev/seed-near-win", () => {
    let seedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      seedApp = await buildApp();
    });

    afterEach(async () => {
      await seedApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    function setUpSeedMocks() {
      const game = makeGame({ id: "g1", joinCode: "DEVGAME" });
      const devPlayer = makePlayer({ id: "p1", gameId: "g1", name: "Dev" });
      const alicePlayer = makePlayer({ id: "p2", gameId: "g1", name: "Alice" });
      const startedGame = { ...game, status: "setup" as const };
      const activeGame = { ...game, status: "active" as const };
      const players = [devPlayer, alicePlayer];

      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockImplementation(async (name: string) =>
        makeProfile({ id: `prof-${name.toLowerCase()}`, name }));
      mockEngine.createGame.mockResolvedValue({ game, player: devPlayer });
      mockEngine.joinGame.mockResolvedValue({ game, player: alicePlayer, players });
      mockEngine.startGame.mockResolvedValue({ game: startedGame, players, wires: [] });
      mockEngine.completeSetup.mockResolvedValue(activeGame);
      mockGamesDb.getGameByJoinCode.mockResolvedValue(activeGame);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);

      return { game: activeGame, devPlayer, alicePlayer };
    }

    it("reassigns a matching non-red wire pair to Dev, cuts everything else, and hands Dev the turn", async () => {
      const { devPlayer } = setUpSeedMocks();

      // Two blue "1"s split across Dev and Alice (the pair to reassign), plus
      // one red and one other-value wire that must be cut, not touched.
      const pairA = makeWire({ id: "w1", playerId: "p1", color: "blue", value: "1", status: "hidden" });
      const pairB = makeWire({ id: "w2", playerId: "p2", color: "blue", value: "1", status: "hidden" });
      const redWire = makeWire({ id: "w3", playerId: "p1", color: "red", value: "2", status: "hidden" });
      const otherWire = makeWire({ id: "w4", playerId: "p2", color: "blue", value: "3", status: "hidden" });
      mockWiresDb.getWiresByGameId.mockResolvedValue([pairA, pairB, redWire, otherWire]);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([pairA]); // Dev's current wires, for rack-position calc
      mockWiresDb.updateWirePlayer.mockImplementation(async (id, playerId, rackPosition) =>
        makeWire({ id, playerId, color: "blue", value: "1", rackPosition, status: "hidden" }));
      mockWiresDb.updateWireStatus.mockImplementation(async (id, status) => makeWire({ id, status }));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-near-win" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ joinCode: "DEVGAME", nearWinValue: "1", nearWinColor: "blue" });

      // Both members of the pair reassigned to Dev, never the red wire.
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledTimes(2);
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledWith("w1", "p1", expect.any(Number));
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledWith("w2", "p1", expect.any(Number));

      // Every other hidden wire cut, the pair itself never cut.
      expect(mockWiresDb.updateWireStatus).toHaveBeenCalledTimes(2);
      expect(mockWiresDb.updateWireStatus).toHaveBeenCalledWith("w3", "cut");
      expect(mockWiresDb.updateWireStatus).toHaveBeenCalledWith("w4", "cut");
      expect(mockWiresDb.updateWireStatus).not.toHaveBeenCalledWith("w1", expect.anything());
      expect(mockWiresDb.updateWireStatus).not.toHaveBeenCalledWith("w2", expect.anything());

      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", devPlayer.id);
    });

    it("returns the same player/profileId response shape as /dev/seed, plus the near-win fields", async () => {
      setUpSeedMocks();
      const pairA = makeWire({ id: "w1", playerId: "p1", color: "blue", value: "4", status: "hidden" });
      const pairB = makeWire({ id: "w2", playerId: "p2", color: "blue", value: "4", status: "hidden" });
      mockWiresDb.getWiresByGameId.mockResolvedValue([pairA, pairB]);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([]);
      mockWiresDb.updateWirePlayer.mockImplementation(async (id, playerId, rackPosition) =>
        makeWire({ id, playerId, color: "blue", value: "4", rackPosition, status: "hidden" }));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-near-win" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        joinCode: "DEVGAME",
        profileId: "prof-dev",
        playerName: "Dev",
        mission: 1,
        players: [
          { name: "Dev", profileId: "prof-dev" },
          { name: "Alice", profileId: "prof-alice" },
          { name: "Bob", profileId: "prof-bob" },
          { name: "Carol", profileId: "prof-carol" },
        ],
        nearWinValue: "4",
        nearWinColor: "blue",
      });
    });

    it("returns 500 if no non-red matching pair exists", async () => {
      setUpSeedMocks();
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ id: "w1", playerId: "p1", color: "blue", value: "1", status: "hidden" }),
        makeWire({ id: "w2", playerId: "p2", color: "red", value: "1", status: "hidden" }),
      ]);

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-near-win" });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Seed failed" });
      expect(mockWiresDb.updateWirePlayer).not.toHaveBeenCalled();
    });

    it("returns 500 on error", async () => {
      mockProfilesDb.getProfileByName.mockRejectedValue(new Error("DB down"));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-near-win" });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Seed failed" });
    });

    // #256 — yellow is colour-scoped (#190 Phase B): any hidden yellow
    // wire(s), not a value match, and legal even with just one (today's
    // placeholder count).
    it("with color: 'yellow', reassigns a hidden yellow wire to Dev, cuts everything else, defaults mission to 3", async () => {
      const { devPlayer } = setUpSeedMocks();

      const yellowWire = makeWire({ id: "w1", playerId: "p2", color: "yellow", value: "11.1", status: "hidden" });
      const blueWire = makeWire({ id: "w2", playerId: "p2", color: "blue", value: "3", status: "hidden" });
      mockWiresDb.getWiresByGameId.mockResolvedValue([yellowWire, blueWire]);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([]);
      mockWiresDb.updateWirePlayer.mockImplementation(async (id, playerId, rackPosition) =>
        makeWire({ id, playerId, color: "yellow", value: "11.1", rackPosition, status: "hidden" }));
      mockWiresDb.updateWireStatus.mockImplementation(async (id, status) => makeWire({ id, status }));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-near-win", payload: { color: "yellow" } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ nearWinValue: "YELLOW", nearWinColor: "yellow" });
      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p1", 3);
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledTimes(1);
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledWith("w1", "p1", expect.any(Number));
      expect(mockWiresDb.updateWireStatus).toHaveBeenCalledWith("w2", "cut");
      expect(mockGamesDb.updateCurrentTurn).toHaveBeenCalledWith("g1", devPlayer.id);
    });

    it("with color: 'yellow' and an explicit mission, uses that mission instead of the yellow default", async () => {
      setUpSeedMocks();
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ id: "w1", playerId: "p2", color: "yellow", value: "11.1", status: "hidden" }),
      ]);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([]);
      mockWiresDb.updateWirePlayer.mockImplementation(async (id, playerId, rackPosition) =>
        makeWire({ id, playerId, color: "yellow", value: "11.1", rackPosition, status: "hidden" }));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-near-win", payload: { color: "yellow", mission: 6 } });

      expect(res.statusCode).toBe(200);
      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p1", 6);
    });

    it("returns 500 with color: 'yellow' when no hidden yellow wire exists", async () => {
      setUpSeedMocks();
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ id: "w1", playerId: "p2", color: "blue", value: "3", status: "hidden" }),
      ]);

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-near-win", payload: { color: "yellow" } });

      expect(res.statusCode).toBe(500);
      expect(mockWiresDb.updateWirePlayer).not.toHaveBeenCalled();
    });

    it("returns 400 for an invalid color", async () => {
      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-near-win", payload: { color: "purple" } });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "color must be 'blue' or 'yellow'" });
    });
  });

  describe("POST /dev/seed-solo-cut-legal", () => {
    let seedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      seedApp = await buildApp();
    });

    afterEach(async () => {
      await seedApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    function setUpSeedMocks() {
      const game = makeGame({ id: "g1", joinCode: "DEVGAME" });
      const devPlayer = makePlayer({ id: "p1", gameId: "g1", name: "Dev" });
      const alicePlayer = makePlayer({ id: "p2", gameId: "g1", name: "Alice" });
      const startedGame = { ...game, status: "setup" as const };
      const activeGame = { ...game, status: "active" as const };
      const players = [devPlayer, alicePlayer];

      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockImplementation(async (name: string) =>
        makeProfile({ id: `prof-${name.toLowerCase()}`, name }));
      mockEngine.createGame.mockResolvedValue({ game, player: devPlayer });
      mockEngine.joinGame.mockResolvedValue({ game, player: alicePlayer, players });
      mockEngine.startGame.mockResolvedValue({ game: startedGame, players, wires: [] });
      mockEngine.completeSetup.mockResolvedValue(activeGame);
      mockGamesDb.getGameByJoinCode.mockResolvedValue(activeGame);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);

      return { game: activeGame, devPlayer, alicePlayer };
    }

    it("reassigns every hidden copy of a non-red value's group to Dev", async () => {
      setUpSeedMocks();

      // 4 blue "1"s split 1/1/1/1 across Dev/Alice/Alice/Alice, plus a red
      // and an other-value wire that must never be touched.
      const devWire = makeWire({ id: "w1", playerId: "p1", color: "blue", value: "1", status: "hidden" });
      const aliceWires = [
        makeWire({ id: "w2", playerId: "p2", color: "blue", value: "1", status: "hidden" }),
        makeWire({ id: "w3", playerId: "p2", color: "blue", value: "1", status: "hidden" }),
        makeWire({ id: "w4", playerId: "p2", color: "blue", value: "1", status: "hidden" }),
      ];
      const redWire = makeWire({ id: "w5", playerId: "p2", color: "red", value: "2", status: "hidden" });
      const otherWire = makeWire({ id: "w6", playerId: "p2", color: "blue", value: "3", status: "hidden" });
      mockWiresDb.getWiresByGameId.mockResolvedValue([devWire, ...aliceWires, redWire, otherWire]);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([devWire]); // Dev's current wires, for rack-position calc
      mockWiresDb.updateWirePlayer.mockImplementation(async (id, playerId, rackPosition) =>
        makeWire({ id, playerId, color: "blue", value: "1", rackPosition, status: "hidden" }));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ joinCode: "DEVGAME", soloCutValue: "1", soloCutColor: "blue" });

      // Only Alice's 3 copies move — Dev's own copy is already in place, and
      // the red/other-value wires are never touched.
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledTimes(3);
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledWith("w2", "p1", expect.any(Number));
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledWith("w3", "p1", expect.any(Number));
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledWith("w4", "p1", expect.any(Number));
      expect(mockWiresDb.updateWirePlayer).not.toHaveBeenCalledWith("w1", expect.anything(), expect.anything());
      expect(mockWiresDb.updateWirePlayer).not.toHaveBeenCalledWith("w5", expect.anything(), expect.anything());
      expect(mockWiresDb.updateWirePlayer).not.toHaveBeenCalledWith("w6", expect.anything(), expect.anything());

      // Unlike near-win, no wires are cut and the turn is left untouched —
      // this seeds a normal active game, not an immediate-win setup.
      expect(mockWiresDb.updateWireStatus).not.toHaveBeenCalled();
      expect(mockGamesDb.updateCurrentTurn).not.toHaveBeenCalled();
    });

    it("returns the same player/profileId response shape as /dev/seed, plus the solo-cut fields", async () => {
      setUpSeedMocks();
      const wires = [1, 2, 3, 4].map(n =>
        makeWire({ id: `w${n}`, playerId: n === 1 ? "p1" : "p2", color: "blue", value: "4", status: "hidden" }));
      mockWiresDb.getWiresByGameId.mockResolvedValue(wires);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([]);
      mockWiresDb.updateWirePlayer.mockImplementation(async (id, playerId, rackPosition) =>
        makeWire({ id, playerId, color: "blue", value: "4", rackPosition, status: "hidden" }));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        joinCode: "DEVGAME",
        profileId: "prof-dev",
        playerName: "Dev",
        mission: 1,
        players: [
          { name: "Dev", profileId: "prof-dev" },
          { name: "Alice", profileId: "prof-alice" },
          { name: "Bob", profileId: "prof-bob" },
          { name: "Carol", profileId: "prof-carol" },
        ],
        soloCutValue: "4",
        soloCutColor: "blue",
      });
    });

    it("returns 500 if no non-red wire group exists", async () => {
      setUpSeedMocks();
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ id: "w1", playerId: "p1", color: "red", value: "1", status: "hidden" }),
        makeWire({ id: "w2", playerId: "p2", color: "red", value: "1", status: "hidden" }),
      ]);

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal" });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Seed failed" });
      expect(mockWiresDb.updateWirePlayer).not.toHaveBeenCalled();
    });

    it("returns 500 on error", async () => {
      mockProfilesDb.getProfileByName.mockRejectedValue(new Error("DB down"));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal" });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Seed failed" });
    });

    // #256 — colour-scoped legality: reassigns every hidden yellow wire
    // (not a value match) to Dev, regardless of how many exist.
    it("with color: 'yellow', reassigns every hidden yellow wire to Dev and defaults mission to 3", async () => {
      setUpSeedMocks();
      const yellowA = makeWire({ id: "w1", playerId: "p2", color: "yellow", value: "11.1", status: "hidden" });
      const yellowB = makeWire({ id: "w2", playerId: "p2", color: "yellow", value: "5.5", status: "hidden" });
      const blueWire = makeWire({ id: "w3", playerId: "p1", color: "blue", value: "3", status: "hidden" });
      mockWiresDb.getWiresByGameId.mockResolvedValue([yellowA, yellowB, blueWire]);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([]);
      mockWiresDb.updateWirePlayer.mockImplementation(async (id, playerId, rackPosition) =>
        makeWire({ id, playerId, color: "yellow", rackPosition, status: "hidden" }));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal", payload: { color: "yellow" } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ soloCutValue: "YELLOW", soloCutColor: "yellow" });
      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p1", 3);
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledTimes(2);
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledWith("w1", "p1", expect.any(Number));
      expect(mockWiresDb.updateWirePlayer).toHaveBeenCalledWith("w2", "p1", expect.any(Number));
      expect(mockWiresDb.updateWirePlayer).not.toHaveBeenCalledWith("w3", expect.anything(), expect.anything());
    });

    it("with color: 'yellow' and an explicit mission, uses that mission instead of the yellow default", async () => {
      setUpSeedMocks();
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ id: "w1", playerId: "p2", color: "yellow", value: "11.1", status: "hidden" }),
      ]);
      mockWiresDb.getWiresByPlayerId.mockResolvedValue([]);
      mockWiresDb.updateWirePlayer.mockImplementation(async (id, playerId, rackPosition) =>
        makeWire({ id, playerId, color: "yellow", rackPosition, status: "hidden" }));

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal", payload: { color: "yellow", mission: 6 } });

      expect(res.statusCode).toBe(200);
      expect(mockEngine.startGame).toHaveBeenCalledWith("g1", "p1", 6);
    });

    it("returns 500 with color: 'yellow' when no hidden yellow wire exists", async () => {
      setUpSeedMocks();
      mockWiresDb.getWiresByGameId.mockResolvedValue([
        makeWire({ id: "w1", playerId: "p2", color: "blue", value: "3", status: "hidden" }),
      ]);

      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal", payload: { color: "yellow" } });

      expect(res.statusCode).toBe(500);
      expect(mockWiresDb.updateWirePlayer).not.toHaveBeenCalled();
    });

    it("returns 400 for an invalid color", async () => {
      const res = await seedApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal", payload: { color: "purple" } });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "color must be 'blue' or 'yellow'" });
    });
  });

  describe("POST /dev/advance-turn", () => {
    let devApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      devApp = await buildApp();
    });

    afterEach(async () => {
      await devApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    it("advances the turn and returns currentTurnPlayerId and playerName", async () => {
      const game = makeGame({ id: "g1", joinCode: "ABCD", status: "active", currentTurnPlayerId: "p1" });
      const updatedGame = { ...game, currentTurnPlayerId: "p2" };
      const players = [
        makePlayer({ id: "p1", name: "Alice", gameId: "g1" }),
        makePlayer({ id: "p2", name: "Bob", gameId: "g1" }),
      ];

      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
      mockEngine.advanceTurn.mockResolvedValue(updatedGame);
      mockPlayersDb.getPlayersByGameId.mockResolvedValue(players);

      const res = await devApp.inject({
        method: "POST",
        url: "/dev/advance-turn",
        payload: { joinCode: "ABCD" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ currentTurnPlayerId: "p2", playerName: "Bob" });
      expect(mockEngine.advanceTurn).toHaveBeenCalledWith("g1");
    });

    it("returns 404 when game is not found", async () => {
      mockGamesDb.getGameByJoinCode.mockResolvedValue(null);

      const res = await devApp.inject({
        method: "POST",
        url: "/dev/advance-turn",
        payload: { joinCode: "XXXX" },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Game not found" });
    });

    it("returns 400 when game is not active", async () => {
      const game = makeGame({ id: "g1", joinCode: "ABCD", status: "setup" });
      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);

      const res = await devApp.inject({
        method: "POST",
        url: "/dev/advance-turn",
        payload: { joinCode: "ABCD" },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "Game is not active" });
    });

    it("returns 400 when joinCode is missing", async () => {
      const res = await devApp.inject({
        method: "POST",
        url: "/dev/advance-turn",
        payload: {},
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "joinCode is required" });
    });

    it("returns 500 on unexpected error", async () => {
      mockGamesDb.getGameByJoinCode.mockRejectedValue(new Error("DB down"));

      const res = await devApp.inject({
        method: "POST",
        url: "/dev/advance-turn",
        payload: { joinCode: "ABCD" },
      });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Failed to advance turn" });
    });
  });

  describe("POST /dev/cleanup", () => {
    let devApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      devApp = await buildApp();
    });

    afterEach(async () => {
      await devApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    it("deletes the game and returns deleted + joinCode", async () => {
      const game = makeGame({ id: "g1", joinCode: "ABCD" });
      mockGamesDb.getGameByJoinCode.mockResolvedValue(game);
      mockGamesDb.deleteGame.mockResolvedValue(true);

      const res = await devApp.inject({
        method: "POST",
        url: "/dev/cleanup",
        payload: { joinCode: "ABCD" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ deleted: true, joinCode: "ABCD" });
      expect(mockGamesDb.deleteGame).toHaveBeenCalledWith("g1");
    });

    it("returns 404 when game is not found", async () => {
      mockGamesDb.getGameByJoinCode.mockResolvedValue(null);

      const res = await devApp.inject({
        method: "POST",
        url: "/dev/cleanup",
        payload: { joinCode: "XXXX" },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Game not found" });
      expect(mockGamesDb.deleteGame).not.toHaveBeenCalled();
    });

    it("returns 400 when joinCode is missing", async () => {
      const res = await devApp.inject({
        method: "POST",
        url: "/dev/cleanup",
        payload: {},
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "joinCode is required" });
    });

    it("returns 500 on unexpected error", async () => {
      mockGamesDb.getGameByJoinCode.mockRejectedValue(new Error("DB down"));

      const res = await devApp.inject({
        method: "POST",
        url: "/dev/cleanup",
        payload: { joinCode: "ABCD" },
      });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Cleanup failed" });
    });
  });

  describe("GET /dev/migrations-status", () => {
    let seedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.ENABLE_DEV_SEED = "true";
      seedApp = await buildApp();
    });

    afterEach(async () => {
      await seedApp.close();
      delete process.env.ENABLE_DEV_SEED;
    });

    it("returns current: true with no missing migrations when schema is up to date", async () => {
      mockMigrationsDb.getMigrationsStatus.mockResolvedValue({
        expected: ["001_initial_schema.sql", "002_mission1_updates.sql"],
        applied: ["001_initial_schema.sql", "002_mission1_updates.sql"],
        missing: [],
        current: true,
      });

      const res = await seedApp.inject({ method: "GET", url: "/dev/migrations-status" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        expected: ["001_initial_schema.sql", "002_mission1_updates.sql"],
        applied: ["001_initial_schema.sql", "002_mission1_updates.sql"],
        missing: [],
        current: true,
      });
    });

    it("returns current: false with the missing migration(s) named when schema is stale", async () => {
      mockMigrationsDb.getMigrationsStatus.mockResolvedValue({
        expected: ["001_initial_schema.sql", "008_duo_cut_pending.sql", "009_dual_cut.sql"],
        applied: ["001_initial_schema.sql"],
        missing: ["008_duo_cut_pending.sql", "009_dual_cut.sql"],
        current: false,
      });

      const res = await seedApp.inject({ method: "GET", url: "/dev/migrations-status" });

      expect(res.statusCode).toBe(200);
      expect(res.json().current).toBe(false);
      expect(res.json().missing).toEqual(["008_duo_cut_pending.sql", "009_dual_cut.sql"]);
    });

    it("returns 500 on unexpected error", async () => {
      mockMigrationsDb.getMigrationsStatus.mockRejectedValue(new Error("DB down"));

      const res = await seedApp.inject({ method: "GET", url: "/dev/migrations-status" });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Migrations status check failed" });
    });
  });

  describe("dev routes gated on NODE_ENV", () => {
    const originalNodeEnv = process.env.NODE_ENV;

    afterEach(() => {
      process.env.NODE_ENV = originalNodeEnv;
      delete process.env.ENABLE_DEV_SEED;
      delete process.env.API_ACCESS_KEY;
      delete process.env.PROFILE_ALLOWLIST;
    });

    it("does not register /dev/seed, /dev/reveal-all-tokens, /dev/hide-dev-tokens, /dev/seed-near-win, /dev/seed-solo-cut-legal, /dev/advance-turn, /dev/cleanup, /dev/flip-scenarios, or /dev/migrations-status when NODE_ENV is production, even if ENABLE_DEV_SEED is true", async () => {
      process.env.ENABLE_DEV_SEED = "true";
      process.env.NODE_ENV = "production";
      process.env.API_ACCESS_KEY = "test-key";
      process.env.PROFILE_ALLOWLIST = "Alice";
      const prodApp = await buildApp();
      const headers = { "x-api-key": "test-key" };

      const seedRes = await prodApp.inject({ method: "POST", url: "/dev/seed", headers });
      const revealRes = await prodApp.inject({ method: "POST", url: "/dev/reveal-all-tokens", payload: { joinCode: "ABCD" }, headers });
      const hideRes = await prodApp.inject({ method: "POST", url: "/dev/hide-dev-tokens", payload: { joinCode: "ABCD" }, headers });
      const seedNearWinRes = await prodApp.inject({ method: "POST", url: "/dev/seed-near-win", headers });
      const seedSoloCutLegalRes = await prodApp.inject({ method: "POST", url: "/dev/seed-solo-cut-legal", headers });
      const advanceRes = await prodApp.inject({ method: "POST", url: "/dev/advance-turn", payload: { joinCode: "ABCD" }, headers });
      const cleanupRes = await prodApp.inject({ method: "POST", url: "/dev/cleanup", payload: { joinCode: "ABCD" }, headers });
      const migrationsStatusRes = await prodApp.inject({ method: "GET", url: "/dev/migrations-status", headers });

      expect(seedRes.statusCode).toBe(404);
      expect(revealRes.statusCode).toBe(404);
      expect(hideRes.statusCode).toBe(404);
      expect(seedNearWinRes.statusCode).toBe(404);
      expect(seedSoloCutLegalRes.statusCode).toBe(404);
      expect(advanceRes.statusCode).toBe(404);
      expect(cleanupRes.statusCode).toBe(404);
      expect(migrationsStatusRes.statusCode).toBe(404);
      const scenariosRes = await prodApp.inject({ method: "GET", url: "/dev/flip-scenarios", headers });
      expect(scenariosRes.statusCode).toBe(404);

      await prodApp.close();
    });
  });

  describe("CORS — Vercel preview origins (issue #121)", () => {
    const originalNodeEnv = process.env.NODE_ENV;

    afterEach(() => {
      process.env.NODE_ENV = originalNodeEnv;
      delete process.env.ENABLE_DEV_SEED;
    });

    it("allows a matching Vercel preview origin when dev tooling is enabled", async () => {
      process.env.ENABLE_DEV_SEED = "true";
      const devApp = await buildApp();

      const res = await devApp.inject({
        method: "GET",
        url: "/health",
        headers: { origin: "https://tabletop-abc1234de-c-azzone416s-projects.vercel.app" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(
        "https://tabletop-abc1234de-c-azzone416s-projects.vercel.app",
      );

      await devApp.close();
    });

    it.each([
      { label: "wrong account scope (lookalike project)", origin: "https://tabletop-abc1234de-attacker-projects.vercel.app" },
      { label: "domain-suffix attack", origin: "https://tabletop-abc1234de-c-azzone416s-projects.vercel.app.attacker.com" },
      { label: "http instead of https", origin: "http://tabletop-abc1234de-c-azzone416s-projects.vercel.app" },
      { label: "unrelated origin", origin: "https://evil.com" },
    ])("rejects a non-matching origin even when dev tooling is enabled ($label)", async ({ origin }) => {
      process.env.ENABLE_DEV_SEED = "true";
      const devApp = await buildApp();

      const res = await devApp.inject({ method: "GET", url: "/health", headers: { origin } });

      expect(res.headers["access-control-allow-origin"]).toBeUndefined();

      await devApp.close();
    });

    it("never allows a preview origin when NODE_ENV is production, even if ENABLE_DEV_SEED is true", async () => {
      process.env.ENABLE_DEV_SEED = "true";
      process.env.NODE_ENV = "production";
      process.env.API_ACCESS_KEY = "test-key";
      process.env.PROFILE_ALLOWLIST = "Alice";
      const prodApp = await buildApp();

      const res = await prodApp.inject({
        method: "GET",
        url: "/health",
        headers: { origin: "https://tabletop-abc1234de-c-azzone416s-projects.vercel.app" },
      });

      expect(res.headers["access-control-allow-origin"]).toBeUndefined();

      await prodApp.close();
      delete process.env.API_ACCESS_KEY;
      delete process.env.PROFILE_ALLOWLIST;
    });

    it("never allows a preview origin when dev tooling is disabled, even outside production", async () => {
      const devToolsOffApp = await buildApp();

      const res = await devToolsOffApp.inject({
        method: "GET",
        url: "/health",
        headers: { origin: "https://tabletop-abc1234de-c-azzone416s-projects.vercel.app" },
      });

      expect(res.headers["access-control-allow-origin"]).toBeUndefined();

      await devToolsOffApp.close();
    });

    it("still honors the static CORS_ORIGINS allowlist regardless of the preview pattern", async () => {
      const res = await app.inject({ method: "GET", url: "/health", headers: { origin: "http://localhost:3000" } });

      expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    });
  });

  describe("#252 — shared-secret access gate", () => {
    let keyedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.API_ACCESS_KEY = "secret-123";
      keyedApp = await buildApp();
    });

    afterEach(async () => {
      await keyedApp.close();
      delete process.env.API_ACCESS_KEY;
    });

    it("does not gate requests when API_ACCESS_KEY is unset (dev/test default)", async () => {
      const res = await app.inject({ method: "GET", url: "/dev/migrations-status" });
      // No route registered (ENABLE_DEV_SEED unset in this describe's `app`) — 404, not 401,
      // proves the gate itself let the request through to routing.
      expect(res.statusCode).toBe(404);
    });

    it("rejects a request with no key when API_ACCESS_KEY is configured", async () => {
      mockProfilesDb.getProfileByName.mockResolvedValue(makeProfile({ id: "prof-1", name: "Alice" }));

      const res = await keyedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Alice", passphrase: "made-up" } });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "Unauthorized" });
      expect(mockProfilesDb.getProfileByName).not.toHaveBeenCalled();
    });

    it("rejects a request with the wrong key", async () => {
      const res = await keyedApp.inject({
        method: "POST",
        url: "/profiles",
        payload: { name: "Alice", passphrase: "made-up" },
        headers: { "x-api-key": "wrong" },
      });

      expect(res.statusCode).toBe(401);
    });

    // #259 — the comparison hashes both sides to a fixed-size digest before
    // calling timingSafeEqual specifically so a length mismatch (shorter OR
    // longer than the real secret) can never throw or behave differently
    // from a same-length wrong guess — both just fail to match.
    it("rejects a wrong key that is much longer than the real secret, without throwing", async () => {
      const res = await keyedApp.inject({
        method: "POST",
        url: "/profiles",
        payload: { name: "Alice", passphrase: "made-up" },
        headers: { "x-api-key": "a".repeat(500) },
      });

      expect(res.statusCode).toBe(401);
    });

    it("accepts the key via the x-api-key header", async () => {
      const profile = makeProfile({ id: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileByName.mockResolvedValue(profile);

      const res = await keyedApp.inject({
        method: "POST",
        url: "/profiles",
        payload: { name: "Alice", passphrase: "made-up" },
        headers: { "x-api-key": "secret-123" },
      });

      expect(res.statusCode).toBe(200);
    });

    it("accepts the key via the apiKey query param (WS upgrade can't send custom headers)", async () => {
      mockWsAuth.authenticateProfile.mockResolvedValue({ profileId: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileById.mockResolvedValue(makeProfile({ id: "prof-1", name: "Alice" }));

      const res = await keyedApp.inject({
        method: "GET",
        url: "/profiles/prof-1?apiKey=secret-123", headers: signedIn(),
      });

      expect(res.statusCode).toBe(200);
    });

    it("never gates /health or /healthz, even when the key is configured and absent", async () => {
      const healthRes = await keyedApp.inject({ method: "GET", url: "/health" });
      const healthzRes = await keyedApp.inject({ method: "GET", url: "/healthz" });

      expect(healthRes.statusCode).toBe(200);
      expect(healthzRes.statusCode).toBe(200);
    });

    // #481 — the opposite of /health's exemption above: /version is
    // diagnostic-per-deploy information, not a liveness probe a platform
    // needs to reach unauthenticated, so it stays behind the gate.
    it("gates /version, unlike /health and /healthz", async () => {
      const res = await keyedApp.inject({ method: "GET", url: "/version" });

      expect(res.statusCode).toBe(401);
    });
  });

  describe("#252 — profile invite allow-list", () => {
    let allowlistedApp: FastifyInstance;

    beforeEach(async () => {
      process.env.PROFILE_ALLOWLIST = "Alice, Bob";
      allowlistedApp = await buildApp();
    });

    afterEach(async () => {
      await allowlistedApp.close();
      delete process.env.PROFILE_ALLOWLIST;
    });

    it("does not gate profile creation when PROFILE_ALLOWLIST is unset (dev/test default)", async () => {
      const profile = makeProfile({ id: "prof-1", name: "Anyone" });
      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockResolvedValue(profile);

      const res = await app.inject({ method: "POST", url: "/profiles", payload: { name: "Anyone", passphrase: "made-up" } });

      expect(res.statusCode).toBe(201);
    });

    it("allows creating a profile whose name is on the allow-list", async () => {
      const profile = makeProfile({ id: "prof-1", name: "Alice" });
      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockResolvedValue(profile);

      const res = await allowlistedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Alice", passphrase: "made-up" } });

      expect(res.statusCode).toBe(201);
      expect(mockProfilesDb.createProfile).toHaveBeenCalledWith("Alice");
    });

    it("matches the allow-list case-insensitively", async () => {
      const profile = makeProfile({ id: "prof-1", name: "alice" });
      mockProfilesDb.getProfileByName.mockResolvedValue(null);
      mockProfilesDb.createProfile.mockResolvedValue(profile);

      const res = await allowlistedApp.inject({ method: "POST", url: "/profiles", payload: { name: "alice", passphrase: "made-up" } });

      expect(res.statusCode).toBe(201);
    });

    it("rejects creating a profile whose name is not on the allow-list", async () => {
      const res = await allowlistedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Mallory", passphrase: "made-up" } });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "This name is not on the invite list" });
      expect(mockProfilesDb.getProfileByName).not.toHaveBeenCalled();
      expect(mockProfilesDb.createProfile).not.toHaveBeenCalled();
    });

    it("does not return an existing profile for a name that isn't on the allow-list (no find-or-create bypass)", async () => {
      // Even though "Mallory" already has a profile row (created before the
      // allow-list existed, say), an uninvited caller posting that exact
      // name must not get it handed back.
      const res = await allowlistedApp.inject({ method: "POST", url: "/profiles", payload: { name: "Mallory", passphrase: "made-up" } });

      expect(res.statusCode).toBe(403);
      expect(mockProfilesDb.getProfileByName).not.toHaveBeenCalled();
    });
  });

  describe("#252 — startup fails closed in production without the gate configured", () => {
    const originalNodeEnv = process.env.NODE_ENV;

    afterEach(() => {
      process.env.NODE_ENV = originalNodeEnv;
      delete process.env.API_ACCESS_KEY;
      delete process.env.PROFILE_ALLOWLIST;
    });

    it("throws when NODE_ENV is production and API_ACCESS_KEY is unset", async () => {
      process.env.NODE_ENV = "production";
      process.env.PROFILE_ALLOWLIST = "Alice";

      await expect(buildApp()).rejects.toThrow(/API_ACCESS_KEY/);
    });

    it("throws when NODE_ENV is production and PROFILE_ALLOWLIST is unset", async () => {
      process.env.NODE_ENV = "production";
      process.env.API_ACCESS_KEY = "secret-123";

      await expect(buildApp()).rejects.toThrow(/PROFILE_ALLOWLIST/);
    });

    it("starts normally in production when both are configured", async () => {
      process.env.NODE_ENV = "production";
      process.env.API_ACCESS_KEY = "secret-123";
      process.env.PROFILE_ALLOWLIST = "Alice";

      const prodApp = await buildApp();
      await prodApp.close();
    });
  });
});
