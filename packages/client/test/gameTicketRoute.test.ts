// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/game-ticket/route";

const mockGetToken = vi.fn();
vi.mock("next-auth/jwt", () => ({ getToken: (...args: unknown[]) => mockGetToken(...args) }));

const request = () => new Request("http://localhost:3000/api/game-ticket", { method: "POST" });
const live = { gameSession: "made-up-session", gameSessionExpiresAt: Date.now() + 60_000 };

describe("POST /api/game-ticket", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    mockGetToken.mockReset().mockResolvedValue(live);
    fetchMock.mockReset().mockResolvedValue(
      Response.json({ ticket: "made-up-ticket", profileId: "p1", extra: "not passed on" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("NEXT_PUBLIC_SERVER_URL", "");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("returns a ticket and never the session", async () => {
    const res = await POST(request());

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ticket: "made-up-ticket", profileId: "p1" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:3001/sessions/ticket");
    expect(init.headers.Authorization).toBe("Bearer made-up-session");
    expect(init.redirect).toBe("error");
  });

  it.each([
    ["nobody is signed in", null],
    ["the cookie has no game session", { sub: "p1" }],
    ["the session has ended", { ...live, gameSessionExpiresAt: 1 }],
  ])("answers 401 when %s", async (_, token) => {
    mockGetToken.mockResolvedValue(token);
    expect((await POST(request())).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the session nowhere insecure", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("NEXT_PUBLIC_SERVER_URL", "http://games.example");
    expect((await POST(request())).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, 401],
    [500, 502],
  ])("maps a server %i to %i", async (server, expected) => {
    fetchMock.mockResolvedValue(new Response("{}", { status: server }));
    expect((await POST(request())).status).toBe(expected);
  });

  it("answers 502 when the server cannot be reached", async () => {
    fetchMock.mockRejectedValue(new Error("unreachable"));
    expect((await POST(request())).status).toBe(502);
  });
});
