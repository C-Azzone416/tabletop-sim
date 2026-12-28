import { vi, describe, it, expect, beforeEach } from "vitest";

// vi.hoisted ensures these are initialized before vi.mock factories run
const captured = vi.hoisted(() => ({
  authorize: null as null | ((credentials: Record<string, unknown>) => Promise<unknown>),
  jwt: null as null | ((args: { token: Record<string, unknown>; user?: Record<string, unknown> }) => Record<string, unknown> | null),
  session: null as null | ((args: { session: Record<string, unknown>; token: Record<string, unknown> }) => Record<string, unknown>),
  authorized: null as null | ((args: { auth: Record<string, unknown> | null; request: { nextUrl: URL } }) => boolean),
}));

vi.mock("next-auth", () => ({
  default: vi.fn((config: Record<string, unknown>) => {
    const providers = config.providers as Record<string, unknown>[];
    captured.authorize = providers[0].authorize as typeof captured.authorize;
    const callbacks = config.callbacks as Record<string, unknown> | undefined;
    captured.jwt = (callbacks?.jwt ?? null) as typeof captured.jwt;
    captured.session = (callbacks?.session ?? null) as typeof captured.session;
    captured.authorized = (callbacks?.authorized ?? null) as typeof captured.authorized;
    return { handlers: {}, signIn: vi.fn(), signOut: vi.fn(), auth: vi.fn() };
  }),
}));

vi.mock("next-auth/providers/credentials", () => ({
  default: vi.fn((config: Record<string, unknown>) => config),
}));

// Importing auth.ts triggers the NextAuth() call, populating captured.*
import "../auth";

describe("auth.ts", () => {
  describe("authorize()", () => {
    const made = { name: "Alice", passphrase: "made-up" };
    const signedIn = {
      ok: true,
      json: async () => ({
        profile: { id: "abc123", name: "Alice" },
        session: { token: "made-up-session", expiresAt: 4_102_444_800_000 },
      }),
    };

    beforeEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.stubEnv("VERCEL", "");
      vi.stubEnv("NEXT_PUBLIC_SERVER_URL", "");
    });

    it.each([
      ["an empty name", { ...made, name: "" }],
      ["a padded name", { ...made, name: " Alice " }],
      ["a long name", { ...made, name: "a".repeat(21) }],
      ["a non-string name", { ...made, name: 42 }],
      ["no passphrase", { name: "Alice" }],
      ["a long passphrase", { ...made, passphrase: "a".repeat(201) }],
    ])("sends nothing for %s", async (_, credentials) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      expect(await captured.authorize!(credentials)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("sends name and passphrase exactly, refusing redirects", async () => {
      const fetchMock = vi.fn().mockResolvedValue(signedIn);
      vi.stubGlobal("fetch", fetchMock);

      expect(await captured.authorize!(made)).toEqual({
        id: "abc123",
        name: "Alice",
        gameSession: "made-up-session",
        gameSessionExpiresAt: 4_102_444_800_000,
      });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("http://localhost:3001/profiles");
      expect(JSON.parse(init.body)).toEqual(made);
      expect(init.redirect).toBe("error");
    });

    it.each([
      ["missing", ""],
      ["not encrypted", "http://games.example"],
    ])("sends nothing from a hosted site when the server address is %s", async (_, url) => {
      vi.stubEnv("VERCEL", "1");
      vi.stubEnv("NEXT_PUBLIC_SERVER_URL", url);
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      expect(await captured.authorize!(made)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      ["the request fails", vi.fn().mockRejectedValue(new Error("Network error"))],
      ["the server refuses", vi.fn().mockResolvedValue({ ok: false })],
      ["no session comes back", vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ profile: { id: "abc123", name: "Alice" } }),
      })],
    ])("signs nobody in when %s", async (_, fetchMock) => {
      vi.stubGlobal("fetch", fetchMock);
      expect(await captured.authorize!(made)).toBeNull();
    });
  });

  describe("jwt callback", () => {
    const live = () => ({ gameSession: "made-up-session", gameSessionExpiresAt: Date.now() + 60_000 });

    it("keeps the game session in the token", () => {
      const session = live();
      const user = { id: "user-id-1", name: "Alice", ...session };
      expect(captured.jwt!({ token: {}, user })).toEqual({ sub: "user-id-1", ...session });
    });

    it("leaves a live token unchanged when no user is provided", () => {
      const token = { sub: "existing-sub", ...live() };
      expect(captured.jwt!({ token })).toEqual(token);
    });

    it.each([
      ["has no game session", { sub: "existing-sub" }],
      ["has ended", { sub: "existing-sub", gameSession: "made-up-session", gameSessionExpiresAt: 1 }],
    ])("signs out a token whose session %s", (_, token) => {
      expect(captured.jwt!({ token })).toBeNull();
    });
  });

  describe("session callback", () => {
    it("maps token.sub to session.user.id", () => {
      const session = { user: { name: "Alice" } } as Record<string, unknown>;
      const token = { sub: "user-id-1" };
      const result = captured.session!({ session, token });
      expect((result.user as Record<string, unknown>).id).toBe("user-id-1");
    });

    it("leaves session unchanged when token has no sub", () => {
      const session = { user: { name: "Alice" } } as Record<string, unknown>;
      const token = {};
      const result = captured.session!({ session, token });
      expect((result.user as Record<string, unknown>).id).toBeUndefined();
    });

    it("leaves session unchanged when session has no user", () => {
      const session = {} as Record<string, unknown>;
      const token = { sub: "user-id-1" };
      const result = captured.session!({ session, token });
      expect(result.user).toBeUndefined();
    });
  });

  // #182: without this callback, `auth` as middleware only populates
  // req.auth — it never actually redirects. This is what makes the
  // /game/:path* matcher in middleware.ts real.
  describe("authorized callback (#182)", () => {
    function req(url: string) {
      return { nextUrl: new URL(url) };
    }

    beforeEach(() => {
      delete process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS;
    });

    it("returns false when there is no session and no dev profileId param", () => {
      expect(captured.authorized!({ auth: null, request: req("http://localhost/game/ABC") })).toBe(false);
    });

    it("returns false when the session has no user", () => {
      expect(captured.authorized!({ auth: {}, request: req("http://localhost/game/ABC") })).toBe(false);
    });

    it("returns true when the session has a user", () => {
      expect(
        captured.authorized!({
          auth: { user: { id: "abc123", name: "Alice" } },
          request: req("http://localhost/game/ABC"),
        }),
      ).toBe(true);
    });

    it("returns false for a dev profileId param when dev tools are off (prod posture)", () => {
      expect(
        captured.authorized!({ auth: null, request: req("http://localhost/game/ABC?profileId=p1") }),
      ).toBe(false);
    });

    it("returns false when dev tools are on but no profileId param is present (closes the real gap)", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      expect(captured.authorized!({ auth: null, request: req("http://localhost/game/ABC") })).toBe(false);
    });

    it("returns true when dev tools are on and a profileId param is present (existing E2E harness)", () => {
      process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS = "true";
      expect(
        captured.authorized!({ auth: null, request: req("http://localhost/game/ABC?profileId=p1") }),
      ).toBe(true);
    });
  });
});
